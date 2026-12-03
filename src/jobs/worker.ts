import fs from "node:fs/promises"
import path from "node:path"
import { Worker, type Job } from "bullmq"
import { parseConfig } from "../config.js"
import { createDatabase } from "../db/database.js"
import { createRepositories } from "../db/repositories.js"
import { ModelManagerClient } from "../clients/model-manager-client.js"
import { WhisperClient } from "../clients/whisper-client.js"
import { FishSpeechClient } from "../clients/fish-speech-client.js"
import { LlamaClient } from "../clients/llama-client.js"
import { QwenTtsClient } from "../clients/qwen-tts-client.js"
import { ApiError, statusCodeOf, attachPartialResult, partialResultOf } from "../errors.js"
import {
  requireModelCapability,
  requiresJsonSchemaCapability,
  requiresToolsCapability,
} from "../models/model-registry.js"
import { audioSpeechSchema } from "./job-types.js"
import type { JobQueuePayload } from "./job-service.js"
import type { createRepositories as ReposType } from "../db/repositories.js"
import { mergeTranscriptWithDiarization, type AnnotatedSegment, type TranscriptSegment } from "./diarization.js"
import { planChunks, probeAudio, extractChunk } from "./audio-chunker.js"
import { recordUsage } from "../usage/usage-service.js"
import { makeLeaseRecorder } from "../usage/lease-recorder.js"
import { wavDurationSeconds } from "./wav-duration.js"
import { subscribeToCancellations } from "./cancel-channel.js"

interface ProcessorDeps {
  repos: ReturnType<typeof ReposType>
  modelManager: ModelManagerClient
  llamaBaseUrl: string
  whisperBaseUrl: string
  fishSpeechBaseUrl: string
  qwenTtsBaseUrl: string
  uploadsDir: string
  voiceProfilesDir: string
  cancellations: CancellationRegistry
}

// Qwen needs a reference transcript, recovered via speaches when a voice profile
// lacks one. Fixed to the same default the sync transcription path uses.
const REFERENCE_STT_MODEL = "Systran/faster-whisper-large-v3"

/** Endpoints the worker files its usage rows under.
 *
 * They are the gateway's paths on purpose: the digest selects by
 * `endpoint LIKE '/v1/audio/transcriptions%'` and friends, so a private name
 * ("worker.transcription") would land in the table and still never be reported. */
const STT_ENDPOINT = "/v1/audio/transcriptions/async"
const SPEECH_ENDPOINT = "/v1/audio/speech"
const CHAT_ENDPOINT = "/v1/chat/completions"

/** What a job spent, filled in by the branch that knows it.
 *
 * Deliberately mutable and set as early as each branch can: a job that dies
 * halfway still consumed the GPU for the audio it was handed, and the summary
 * only means something if failures carry their cost too. */
interface UsageDraft {
  endpoint: string
  model: string | null
  audioSeconds?: number | null
  inputTokens?: number | null
  outputTokens?: number | null
  inputCharacters?: number | null
}

/** The public model name a synthesis provider is reported under.
 *
 * Clients ask for `local/qwen-tts`, and the sync path records exactly that — the
 * async path must match or one model shows up twice. Fish has no published alias
 * yet (it is not in the VRAM budget), so it is named after itself. */
function speechModelName(provider: string): string {
  if (provider === "fish") return "local/fish-speech"
  return "local/qwen-tts"
}

/** Seconds of generated audio, or null if the bytes aren't a wav we can read.
 *  Backends may return mp3 or something unexpected; a duration we cannot measure
 *  is a missing number, never a failed job. */
function wavSecondsOrNull(bytes: Buffer): number | null {
  try {
    return wavDurationSeconds(bytes)
  } catch {
    return null
  }
}

export function createWorkerProcessor(deps: ProcessorDeps) {
  const { repos, modelManager, llamaBaseUrl, whisperBaseUrl, fishSpeechBaseUrl, qwenTtsBaseUrl, uploadsDir, voiceProfilesDir, cancellations } = deps
  const llama = new LlamaClient(llamaBaseUrl)
  const whisper = new WhisperClient(whisperBaseUrl)
  const fish = new FishSpeechClient(fishSpeechBaseUrl)
  const qwen = new QwenTtsClient(qwenTtsBaseUrl)

  /**
   * Qwen needs the reference transcript. Profiles created before it existed — or
   * whose transcription failed, since voice-profile-routes treats it as non-fatal —
   * carry NULL, so recover it once and persist.
   *
   * This MUST run before the qwen lease is acquired: speaches is a separate GPU
   * backend, and calling it from inside a held qwen lease would evict the very
   * backend that lease is protecting.
   */
  async function resolveReferenceText(
    profile: {
      id: string
      audioPath: string
      referenceText: string | null
    },
    jobId: string,
  ): Promise<string> {
    if (profile.referenceText?.trim()) return profile.referenceText.trim()

    // `undefined` keeps the client's default TTL; the job id is what the lease
    // event needs so the digest can charge this wait to this job.
    const { text } = await modelManager.withLease("speaches", "transcribe", async () => {
      await whisper.ensureModel(REFERENCE_STT_MODEL)
      return whisper.transcribeFile(profile.audioPath, "reference.wav", REFERENCE_STT_MODEL)
    }, undefined, jobId)

    const recovered = text.trim()
    if (!recovered) {
      throw new ApiError(
        `Voice profile ${profile.id} has no reference text and transcribing it produced nothing`,
        422,
        "invalid_request",
      )
    }
    repos.voiceProfiles.setReferenceText(profile.id, recovered)
    return recovered
  }

  /**
   * One usage_events row per finished attempt, success or failure.
   *
   * Never throws: it runs after the job has already been marked done, and losing
   * a statistics row must not turn a completed transcription into a failed one.
   */
  function recordJobUsage(params: {
    jobId: string
    apiKeyId: string | undefined
    usage: UsageDraft | null
    statusCode: number
    durationMs: number
  }): void {
    const { jobId, apiKeyId, usage, durationMs } = params
    // No draft: a job type that spends nothing measurable (or an unknown one).
    // No key: a message queued before the accounting shipped — usage_events.api_key_id
    // is NOT NULL, so there is nothing to attribute the row to.
    if (!usage || !apiKeyId) return

    try {
      const dbJob = repos.jobs.find(jobId)
      if (!dbJob) return
      // Branches that fail a job without throwing (unknown voice profile, escaped
      // file path) leave no error to read a status off — they are still failures.
      const statusCode =
        params.statusCode >= 400 ? params.statusCode : dbJob.status === "failed" ? 500 : params.statusCode

      recordUsage(repos, {
        projectId: dbJob.projectId,
        apiKeyId,
        jobId,
        endpoint: usage.endpoint,
        model: usage.model,
        inputTokens: usage.inputTokens ?? null,
        outputTokens: usage.outputTokens ?? null,
        audioSeconds: usage.audioSeconds ?? null,
        inputCharacters: usage.inputCharacters ?? null,
        durationMs,
        statusCode,
      })
    } catch (err) {
      console.warn({ jobId, err }, "failed to record usage event")
    }
  }

  return async (job: Job<JobQueuePayload>) => {
    const { jobId, type, apiKeyId } = job.data
    const startedAt = Date.now()
    let usage: UsageDraft | null = null
    let statusCode = 200

    if (!repos.jobs.markRunning(jobId)) {
      // The row is cancelled — do not start. This is what closes the retry-after-
      // cancel hole: the row can be `cancelled` here in at least three ways —
      // (1) it was `running` between backoff attempts (recordFailedAttempt leaves
      // it there on purpose) and got cancelled before the next attempt fired,
      // (2) a worker restart or redeploy returned a stalled job to `wait` while the
      // row still said `running`, or (3) the route's `remove()` lost the race with
      // BullMQ handing the job to a worker and fell through to markRunning here.
      // `discard()` stops BullMQ from retrying an attempt that was never allowed
      // to start, same as the STT cancellation branch below.
      job.discard()
      return
    }
    const cancelSignal = cancellations.register(jobId)

    try {
      switch (type) {
        case "chat.completion": {
          const dbJob = repos.jobs.find(jobId)
          const req = dbJob!.request as Record<string, unknown> & {
            model: string
            tools?: unknown
            response_format?: unknown
          }
          // Named before the guards below can reject it, so a job that never reached
          // llama still shows up as an attempt against that model.
          const chatUsage: UsageDraft = { endpoint: CHAT_ENDPOINT, model: req.model ?? null }
          usage = chatUsage

          // Mirror the sync path's alias resolution + capability guard (chat-routes.ts) so a
          // job created either via the async chat-completions fallback or directly via
          // POST /v1/jobs can't reach llama.cpp with an unresolved public alias or a
          // capability (tools/json_schema) the model doesn't declare.
          const alias = requireModelCapability(repos.modelAliases.find(req.model), "chat")
          if (requiresToolsCapability(req)) {
            requireModelCapability(alias, "tools")
          }
          if (requiresJsonSchemaCapability(req)) {
            requireModelCapability(alias, "json_schema")
          }
          // The digest groups tokens by model: the sync route reports the public
          // alias, so the async path must too or one model shows up as two.
          chatUsage.model = alias.publicName

          // Jobs are polled for a final result, not streamed — force stream:false regardless
          // of what the queued request asked for.
          const result = await modelManager.withLease("llama", "chat", () =>
            llama.chatCompletions({ ...req, model: alias.backendModel, stream: false }),
            undefined,
            jobId,
          )
          if (result.type !== "json") {
            throw new ApiError(
              "Streaming is not supported for async chat completion jobs",
              422,
              "invalid_request",
            )
          }
          chatUsage.inputTokens = result.data.usage?.prompt_tokens ?? null
          chatUsage.outputTokens = result.data.usage?.completion_tokens ?? null
          repos.jobs.markSucceeded(jobId, { ...result.data, model: alias.publicName })
          break
        }

        case "audio.transcription": {
          const dbJob = repos.jobs.find(jobId)
          const req = dbJob!.request as {
            filePath: string
            filename?: string
            language?: string
            model?: string
            vad_filter?: boolean
            diarize?: boolean
          }
          // #1 resolve public alias -> backend model id; large-v3 is the fixed default.
          const backendModel =
            (req.model ? repos.modelAliases.find(req.model)?.backendModel : undefined) ??
            "Systran/faster-whisper-large-v3"
          // Same public name the gateway filed the 202 row under.
          const sttUsage: UsageDraft = { endpoint: STT_ENDPOINT, model: req.model ?? "local/whisper" }
          usage = sttUsage

          const ext = path.extname(req.filename ?? req.filePath) || ".bin"

          // #2 chunk long audio so no single request exceeds the GPU's activation-buffer limit.
          const { durationSec, silencePoints } = await probeAudio(req.filePath)
          // Already measured for chunking; this is the "minutes of audio" the digest sums.
          sttUsage.audioSeconds = durationSec
          const chunks = planChunks(durationSec, silencePoints)
          const chunkPaths: string[] = []

          try {
            // Hold a single lease for the whole multi-chunk transcription pass (model load +
            // every chunk), so the manager sees one contiguous "transcribe" workload rather than
            // a burst of unguarded backend calls.
            const { texts, segments } = await modelManager.withLease("speaches", "transcribe", async () => {
              await whisper.ensureModel(backendModel)
              const texts: string[] = []
              const segments: TranscriptSegment[] = []
              // A chunk with no speech in it is a pause in the recording, not a failure of the
              // recording. Counted rather than fatal — see the rethrow after the loop.
              let silentChunks = 0
              let silentChunkError: ApiError | undefined
              for (const chunk of chunks) {
                const chunkPath = `${req.filePath}.chunk${chunk.index}.wav`
                chunkPaths.push(chunkPath)
                await extractChunk(req.filePath, chunk.startSec, chunk.endSec, chunkPath)
                let part: { text: string; segments: TranscriptSegment[] }
                try {
                  part = await whisper.transcribeFile(
                    chunkPath,
                    "audio.wav",
                    backendModel,
                    req.language,
                    req.vad_filter ?? true,
                    cancelSignal,
                  )
                } catch (err) {
                  // speaches answers 500 for a chunk silero VAD finds no speech in (faster-whisper
                  // raises "No clip timestamps found"), which whisper-client maps to a 422. Letting
                  // that escape here cost job_bGkzz7LumVi9 (2026-08-21) its 24 already-transcribed
                  // chunks over a single silent minute in an hour-long recording — and since
                  // planChunks deliberately cuts on silence, a chunk landing wholly inside a pause
                  // is the normal case, not a freak one.
                  if (err instanceof ApiError && err.code === "no_speech_detected") {
                    silentChunks += 1
                    silentChunkError = err
                    continue
                  }
                  // Terminal for this pass. Carry what is already transcribed so an hour of GPU
                  // time is not discarded along with the attempt.
                  if (texts.length) {
                    attachPartialResult(err, {
                      text: texts.join(" "),
                      partial: true,
                      failed_at_chunk: chunk.index,
                    })
                  }
                  throw err
                }
                if (part.text.trim()) texts.push(part.text.trim())
                for (const seg of part.segments) {
                  segments.push({
                    start: seg.start + chunk.startSec,
                    end: seg.end + chunk.startSec,
                    text: seg.text,
                    ...(seg.words && {
                      words: seg.words.map((w) => ({
                        start: w.start + chunk.startSec,
                        end: w.end + chunk.startSec,
                        word: w.word,
                      })),
                    }),
                  })
                }
              }
              // Only with every chunk silent is the backend's verdict true of the recording
              // itself; rethrowing its own error keeps the wording in one place.
              if (silentChunkError && silentChunks === chunks.length) throw silentChunkError
              return { texts, segments }
            }, undefined, jobId)

            let result: {
              text: string
              segments?: AnnotatedSegment[]
              diarization_skipped?: true
              diarization_error?: string
            } = { text: texts.join(" ") }

            // #3 diarization runs as a SEPARATE pass over the whole file (speaker labels must be
            // consistent), and needs a clean GPU: speaches' DELETE /v1/models does NOT free CUDA
            // VRAM (the allocator keeps it). Diarize doesn't fit in the budget on top of a
            // resident transcribe lease, so leasing "speaches"/"diarize" makes the manager
            // restart speaches itself to reclaim memory — no explicit restart call here.
            // Degrade gracefully — the transcript is already captured in memory.
            if (req.diarize) {
              try {
                const audioFilename = `audio${ext}`
                const diarizationSegments = await modelManager.withLease("speaches", "diarize", () =>
                  whisper.diarizeFile(req.filePath, audioFilename, cancelSignal),
                  undefined,
                  jobId,
                )
                result = {
                  text: result.text,
                  segments: mergeTranscriptWithDiarization(segments, diarizationSegments),
                }
              } catch (diarErr) {
                // A cancellation surfacing here is the user's decision, not a diarization
                // hiccup — swallowing it into "degrade gracefully" would let the job fall
                // through to the success path below with a real transcript, even though it
                // was cancelled. Rethrow so the outer catch takes the same discard() +
                // unlink() + rethrow path it takes for any other cancelled attempt.
                if (cancellations.isCancelled(jobId)) {
                  throw diarErr
                }
                result.diarization_skipped = true
                result.diarization_error =
                  diarErr instanceof Error ? diarErr.message : String(diarErr)
              }
            }

            await fs.unlink(req.filePath).catch(() => {})
            repos.jobs.markSucceeded(jobId, result)
          } catch (err) {
            // Cancelled, not broken. discard() is what actually stops the retry:
            // verified on bullmq 5.78.0, `discard()` sets the flag at
            // classes/job.js:986 and shouldRetryJob reads it at classes/job.js:491.
            // Without it, attempts: 3 would rerun the job the user just cancelled.
            if (cancellations.isCancelled(jobId)) {
              job.discard()
              await fs.unlink(req.filePath).catch(() => {})
              throw err
            }
            // Terminal failure: remove the source upload so it doesn't leak. On a 503 the job
            // will be retried by BullMQ, so keep the source for the retry.
            if (!(err instanceof ApiError && err.statusCode === 503)) {
              await fs.unlink(req.filePath).catch(() => {})
            }
            throw err
          } finally {
            // Always remove temp chunks (regenerated on every attempt); leave the source in place
            // on a thrown 503 so BullMQ can retry it.
            await Promise.all(chunkPaths.map((p) => fs.unlink(p).catch(() => {})))
          }
          break
        }

        case "voice.clone.speech": {
          const dbJob = repos.jobs.find(jobId)
          const req = dbJob!.request as {
            voice_id: string
            input: string
            language: string
            provider?: string
          }
          const provider = req.provider ?? "qwen"
          // Filed under the speech endpoint like any other synthesis: cloned minutes
          // are generated minutes, and the digest counts them together.
          const cloneUsage: UsageDraft = {
            endpoint: SPEECH_ENDPOINT,
            model: speechModelName(provider),
            inputCharacters: typeof req.input === "string" ? req.input.length : null,
          }
          usage = cloneUsage

          const voiceProfile = repos.voiceProfiles.find(req.voice_id)
          if (!voiceProfile) {
            repos.jobs.markFailed(jobId, `Voice profile not found: ${req.voice_id}`)
            break
          }
          if (voiceProfile.projectId !== dbJob!.projectId) {
            repos.jobs.markFailed(jobId, `Voice profile not found: ${req.voice_id}`)
            break
          }

          // fish is undeclared in the VRAM budget profile today (the ai-lab-fish-speech-1
          // container doesn't exist yet), so withLease("fish", "speech", ...) throws a costOf
          // error here and the job fails via the normal catch below — expected, not special-cased.
          let audio: { bytes: Buffer; contentType: string }
          if (provider === "qwen") {
            // Resolved before the lease is taken — see resolveReferenceText.
            const referenceText = await resolveReferenceText(voiceProfile, jobId)
            audio = await modelManager.withLease("qwen", "speech", () =>
              qwen.synthesize({
                text: req.input,
                referenceAudioPath: voiceProfile.audioPath,
                referenceText,
                language: req.language ?? "ru",
              }),
              undefined,
              jobId,
            )
          } else {
            audio = await modelManager.withLease(
              "fish",
              "speech",
              () =>
                fish.synthesize({
                  text: req.input,
                  referenceAudioPath: voiceProfile.audioPath,
                  referenceText: voiceProfile.referenceText ?? undefined,
                }),
              undefined,
              jobId,
            )
          }
          cloneUsage.audioSeconds = wavSecondsOrNull(audio.bytes)

          const outputDir = path.join(voiceProfilesDir, "outputs")
          await fs.mkdir(outputDir, { recursive: true })
          const outputPath = path.join(outputDir, `${jobId}.wav`)
          await fs.writeFile(outputPath, audio.bytes)
          repos.jobs.markSucceeded(jobId, {
            audio_path: outputPath,
            duration_seconds: null,
            content_type: audio.contentType,
          })
          break
        }

        case "audio.speech": {
          const dbJob = repos.jobs.find(jobId)
          const req = audioSpeechSchema.parse(dbJob!.request)
          const speechUsage: UsageDraft = {
            endpoint: SPEECH_ENDPOINT,
            model: speechModelName(req.provider),
            inputCharacters: req.input.length,
          }
          usage = speechUsage

          let audio: { bytes: Buffer; contentType: string }
          if (req.provider === "qwen") {
            if (req.speed !== undefined || req.temperature !== undefined || req.repetition_penalty !== undefined) {
              // These were xtts-api-server knobs with no Qwen equivalent. Accepting
              // them silently would imply they did something.
              console.warn({ jobId }, "speed/temperature/repetition_penalty are ignored for local/qwen-tts")
            }
            if (!req.voice_id) {
              repos.jobs.markFailed(jobId, "local/qwen-tts requires a voice profile (voice_id missing)")
              break
            }
            const profile = repos.voiceProfiles.find(req.voice_id)
            if (!profile) {
              repos.jobs.markFailed(jobId, `Voice profile not found: ${req.voice_id}`)
              break
            }
            if (profile.projectId !== dbJob!.projectId) {
              repos.jobs.markFailed(jobId, `Voice profile not found: ${req.voice_id}`)
              break
            }
            const referenceText = await resolveReferenceText(profile, jobId)
            audio = await modelManager.withLease("qwen", "speech", () =>
              qwen.synthesize({
                text: req.input,
                referenceAudioPath: profile.audioPath,
                referenceText,
                language: req.language,
              }),
              undefined,
              jobId,
            )
          } else {
            // Unreachable through the schema (provider is a one-value enum), kept so a
            // stale queued job from before the xtts retirement fails loudly instead of
            // silently synthesising in some other voice.
            repos.jobs.markFailed(jobId, `Unsupported speech provider: ${req.provider}`)
            break
          }
          speechUsage.audioSeconds = wavSecondsOrNull(audio.bytes)

          const outputDir = path.join(voiceProfilesDir, "outputs")
          await fs.mkdir(outputDir, { recursive: true })
          const outputPath = path.join(outputDir, `${jobId}.wav`)
          await fs.writeFile(outputPath, audio.bytes)
          repos.jobs.markSucceeded(jobId, {
            audio_path: outputPath,
            duration_seconds: null,
            content_type: audio.contentType,
          })
          break
        }

        default:
          repos.jobs.markFailed(jobId, `Unhandled job type: ${type}`)
      }
    } catch (err) {
      // A cancellation aborts the backend request itself, which the whisper client
      // collapses to the same ApiError(503, "backend_unavailable") a real outage
      // produces (see whisper-client.ts's fetch catch blocks). Recording that as a
      // real 5xx here would count a user pressing cancel toward get5xxSince's
      // outage threshold (src/monitor/db.ts) — six cancellations in one window
      // would page an operator with a false "5xx spike" alert
      // (src/monitor/errors.ts). 499 ("client closed request") is the conventional
      // code for "the caller went away", and it is not >= 500, so it stays
      // invisible to that alert on purpose.
      statusCode = cancellations.isCancelled(jobId) ? 499 : statusCodeOf(err)
      // Transient backend errors (503) → re-throw so BullMQ retries with backoff. No partial is
      // persisted on that path on purpose: the retry redoes the whole file from scratch, so a
      // half-transcript written here would be overwritten anyway and would meanwhile show a
      // caller a truncated result for a job still in flight.
      if (err instanceof ApiError && err.statusCode === 503) throw err
      repos.jobs.markFailed(
        jobId,
        err instanceof Error ? err.message : String(err),
        partialResultOf(err),
      )
    } finally {
      // In `finally` so the re-thrown 503 above is recorded too: that attempt held
      // the GPU and produced nothing, which is exactly what the digest is for.
      recordJobUsage({ jobId, apiKeyId, usage, statusCode, durationMs: Date.now() - startedAt })
      cancellations.release(jobId)
    }
  }
}

/**
 * One AbortController per job currently being processed.
 *
 * `isCancelled` survives the abort on purpose: the processor's catch block runs
 * after the abort has already propagated as a rejected fetch, and it needs to
 * tell "the user cancelled this" from "the backend went away" — the two get
 * opposite treatment, one is terminal and the other is worth a retry.
 */
export function createCancellationRegistry() {
  const controllers = new Map<string, AbortController>()
  const cancelled = new Set<string>()

  return {
    register(jobId: string): AbortSignal {
      const controller = new AbortController()
      controllers.set(jobId, controller)
      cancelled.delete(jobId)
      return controller.signal
    },
    release(jobId: string): void {
      controllers.delete(jobId)
      cancelled.delete(jobId)
    },
    cancel(jobId: string): boolean {
      const controller = controllers.get(jobId)
      if (!controller) return false
      cancelled.add(jobId)
      controller.abort()
      return true
    },
    isCancelled(jobId: string): boolean {
      return cancelled.has(jobId)
    },
  }
}

export type CancellationRegistry = ReturnType<typeof createCancellationRegistry>

/** The parts of a BullMQ job the failed handler reads. */
interface FailedJobView {
  data: { jobId: string }
  attemptsMade: number
  opts: { attempts?: number }
}

/**
 * Record one failed attempt, finalizing the job only when BullMQ is done retrying.
 *
 * BullMQ emits "failed" after *every* attempt, not only the last one. The processor
 * above already marks non-503 failures itself and swallows them, so what reaches this
 * handler is the 503s it re-throws — precisely the ones BullMQ is meant to retry —
 * plus the failures the queue raises on its own, such as a stalled job. Marking the job
 * failed here on the first attempt therefore contradicted the queue on exactly the
 * cases that were still in flight.
 *
 * That is what made the 2026-08-17 qwen-tts outage look worse than it was: the DB row
 * flipped to `failed` after attempt 1, the bot polling `GET /v1/jobs/:id` reported an
 * error to the user and stopped polling, and BullMQ went on to burn two more GPU
 * leases on a job everyone downstream already considered finished.
 *
 * Leaving the row alone between attempts keeps it `running`, which is the truth: the
 * job is still queued for another try.
 */
export function recordFailedAttempt(
  jobs: {
    markFailed: (id: string, error: string) => void
    /** Optional so the older tests, which mock only markFailed, keep compiling. */
    find?: (id: string) => { status: string } | null
  },
  job: FailedJobView | undefined,
  err: unknown,
): void {
  // A cancelled row is already terminal and already truthful. Rewriting it as
  // "failed" would show the user an error for something they asked for, and
  // announcing a retry would be worse: the job is not coming back.
  if (job && jobs.find?.(job.data.jobId)?.status === "cancelled") {
    console.warn({ jobId: job.data.jobId }, "job attempt ended because it was cancelled")
    return
  }

  if (!job) {
    // No job context means BullMQ could not load the job (e.g. it was removed
    // mid-flight). Nothing to finalize, but the failure still belongs in the log.
    console.error({ err }, "job failed with no job context")
    return
  }

  // Verified against bullmq 5.78.0, because the whole fix rests on it: Job.moveToFailed
  // increments attemptsMade at its very end, on the retry branch and the final one alike
  // (classes/job.js:555), and only then does the worker emit "failed"
  // (classes/worker.js:662-663). So attemptsMade here already counts the attempt that
  // just failed, and `attemptsMade < attempts` is the same line the queue itself draws in
  // shouldRetryJob, which tests `attemptsMade + 1 < attempts` *before* that increment
  // (classes/job.js:490). An unset `attempts` means a single try, hence the 0 default.
  //
  // If a bullmq upgrade moves that increment, jobs stop being finalized and sit in
  // `running` forever — tests/worker-failed-handler.test.ts pins the expected arithmetic.
  const attempts = job.opts.attempts ?? 0
  if (job.attemptsMade < attempts) {
    console.warn(
      { jobId: job.data.jobId, attempt: job.attemptsMade, attempts, err },
      "job attempt failed, queued for retry",
    )
    return
  }

  jobs.markFailed(job.data.jobId, err instanceof Error ? err.message : String(err))
  console.error({ jobId: job.data.jobId, err }, "job failed after all retries")
}

// Only run as entry point, not when imported as a module
if (import.meta.url === new URL(process.argv[1], import.meta.url).href) {
  const config = parseConfig()
  const db = createDatabase(config.databasePath)
  const repos = createRepositories(db)
  const modelManager = new ModelManagerClient(config.modelManagerUrl, {
    recorder: makeLeaseRecorder(repos, { warn: (details, message) => console.warn(details, message) }),
  })

  const cancellations = createCancellationRegistry()
  const cancelSubscription = subscribeToCancellations(config.redisUrl, (jobId) => {
    if (cancellations.cancel(jobId)) {
      console.warn({ jobId }, "cancelling job on request")
    }
  })

  const processor = createWorkerProcessor({
    repos,
    modelManager,
    llamaBaseUrl: config.llamaBaseUrl,
    whisperBaseUrl: config.whisperBaseUrl,
    fishSpeechBaseUrl: config.fishSpeechBaseUrl,
    qwenTtsBaseUrl: config.qwenTtsBaseUrl,
    uploadsDir: config.uploadsDir,
    voiceProfilesDir: config.voiceProfilesDir,
    cancellations,
  })

  const worker = new Worker<JobQueuePayload>("ai-lab-jobs", processor, {
    connection: { url: config.redisUrl },
    concurrency: 1,
  })

  worker.on("failed", (job, err) => {
    recordFailedAttempt(repos.jobs, job, err)
  })

  const closeWorker = async () => {
    await worker.close()
    await cancelSubscription.close()
    db.close()
  }

  process.on("SIGTERM", () => void closeWorker())
  process.on("SIGINT", () => void closeWorker())
}
