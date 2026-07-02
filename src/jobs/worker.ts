import fs from "node:fs/promises"
import path from "node:path"
import { Worker, type Job } from "bullmq"
import { parseConfig } from "../config.js"
import { createDatabase } from "../db/database.js"
import { createRepositories } from "../db/repositories.js"
import { ModelManagerClient } from "../clients/model-manager-client.js"
import { WhisperClient } from "../clients/whisper-client.js"
import { XttsClient, DEFAULT_XTTS_SETTINGS, type XttsSettings } from "../clients/xtts-client.js"
import { FishSpeechClient } from "../clients/fish-speech-client.js"
import { LlamaClient } from "../clients/llama-client.js"
import { ApiError } from "../errors.js"
import { audioSpeechSchema } from "./job-types.js"
import type { JobQueuePayload } from "./job-service.js"
import type { createRepositories as ReposType } from "../db/repositories.js"
import { mergeTranscriptWithDiarization, type AnnotatedSegment, type TranscriptSegment } from "./diarization.js"
import { planChunks, probeAudio, extractChunk } from "./audio-chunker.js"

interface ProcessorDeps {
  repos: ReturnType<typeof ReposType>
  modelManager: ModelManagerClient
  llamaBaseUrl: string
  whisperBaseUrl: string
  xttsBaseUrl: string
  fishSpeechBaseUrl: string
  voiceProfilesDir: string
}

export function createWorkerProcessor(deps: ProcessorDeps) {
  const { repos, modelManager, llamaBaseUrl, whisperBaseUrl, xttsBaseUrl, fishSpeechBaseUrl, voiceProfilesDir } = deps
  const llama = new LlamaClient(llamaBaseUrl)
  const whisper = new WhisperClient(whisperBaseUrl)
  const xtts = new XttsClient(xttsBaseUrl)
  const fish = new FishSpeechClient(fishSpeechBaseUrl)

  return async (job: Job<JobQueuePayload>) => {
    const { jobId, type } = job.data
    repos.jobs.markRunning(jobId)

    try {
      switch (type) {
        case "chat.completion": {
          await modelManager.activate("llama")
          const dbJob = repos.jobs.find(jobId)
          const result = await llama.chatCompletions(dbJob!.request as Record<string, unknown>)
          repos.jobs.markSucceeded(jobId, result)
          break
        }

        case "audio.transcription": {
          await modelManager.activate("speaches")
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
          await whisper.ensureModel(backendModel)

          const ext = path.extname(req.filename ?? req.filePath) || ".bin"

          // #2 chunk long audio so no single request exceeds the GPU's activation-buffer limit.
          const { durationSec, silencePoints } = await probeAudio(req.filePath)
          const chunks = planChunks(durationSec, silencePoints)
          const chunkPaths: string[] = []

          try {
            const texts: string[] = []
            const segments: TranscriptSegment[] = []
            for (const chunk of chunks) {
              const chunkPath = `${req.filePath}.chunk${chunk.index}.wav`
              chunkPaths.push(chunkPath)
              await extractChunk(req.filePath, chunk.startSec, chunk.endSec, chunkPath)
              const part = await whisper.transcribeFile(
                chunkPath,
                "audio.wav",
                backendModel,
                req.language,
                req.vad_filter ?? true,
              )
              if (part.text.trim()) texts.push(part.text.trim())
              for (const seg of part.segments) {
                segments.push({
                  start: seg.start + chunk.startSec,
                  end: seg.end + chunk.startSec,
                  text: seg.text,
                })
              }
            }

            let result: {
              text: string
              segments?: AnnotatedSegment[]
              diarization_skipped?: true
              diarization_error?: string
            } = { text: texts.join(" ") }

            // #3 diarization runs as a SEPARATE pass over the whole file (speaker labels must be
            // consistent). It needs a clean GPU: speaches' DELETE /v1/models does NOT free CUDA
            // VRAM (the allocator keeps it), so we RESTART speaches to reclaim memory before
            // diarizing. Degrade gracefully — the transcript is already captured in memory.
            if (req.diarize) {
              try {
                await modelManager.restart("speaches")
                const audioFilename = `audio${ext}`
                const diarizationSegments = await whisper.diarizeFile(req.filePath, audioFilename)
                result = {
                  text: result.text,
                  segments: mergeTranscriptWithDiarization(segments, diarizationSegments),
                }
              } catch (diarErr) {
                result.diarization_skipped = true
                result.diarization_error =
                  diarErr instanceof Error ? diarErr.message : String(diarErr)
              }
            }

            await fs.unlink(req.filePath).catch(() => {})
            repos.jobs.markSucceeded(jobId, result)
          } catch (err) {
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
          const provider = req.provider ?? "xtts"

          if (provider === "fish") {
            await modelManager.activate("fish")
          } else {
            await modelManager.activate("xtts")
          }

          const voiceProfile = repos.voiceProfiles.find(req.voice_id)
          if (!voiceProfile) {
            repos.jobs.markFailed(jobId, `Voice profile not found: ${req.voice_id}`)
            break
          }

          let audio: { bytes: Buffer; contentType: string }
          if (provider === "fish") {
            audio = await fish.synthesize({
              text: req.input,
              referenceAudioPath: voiceProfile.audioPath,
              referenceText: voiceProfile.referenceText ?? undefined,
            })
          } else {
            audio = await xtts.synthesize({
              text: req.input,
              speakerWavPath: voiceProfile.audioPath,
              language: req.language ?? "ru",
            })
          }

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

          await modelManager.activate("xtts")

          const settings: XttsSettings = {
            ...DEFAULT_XTTS_SETTINGS,
            ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
            ...(req.speed !== undefined ? { speed: req.speed } : {}),
            ...(req.repetition_penalty !== undefined ? { repetition_penalty: req.repetition_penalty } : {}),
          }
          await xtts.setSettings(settings)

          const audio = await xtts.synthesize({
            text: req.input,
            speakerWavPath: req.speaker_wav,
            language: req.language,
          })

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
      // Transient backend errors (503) → re-throw so BullMQ retries with backoff
      if (err instanceof ApiError && err.statusCode === 503) throw err
      repos.jobs.markFailed(jobId, err instanceof Error ? err.message : String(err))
    }
  }
}

// Only run as entry point, not when imported as a module
if (import.meta.url === new URL(process.argv[1], import.meta.url).href) {
  const config = parseConfig()
  const db = createDatabase(config.databasePath)
  const repos = createRepositories(db)
  const modelManager = new ModelManagerClient(config.modelManagerUrl)

  const processor = createWorkerProcessor({
    repos,
    modelManager,
    llamaBaseUrl: config.llamaBaseUrl,
    whisperBaseUrl: config.whisperBaseUrl,
    xttsBaseUrl: config.xttsBaseUrl,
    fishSpeechBaseUrl: config.fishSpeechBaseUrl,
    voiceProfilesDir: config.voiceProfilesDir,
  })

  const worker = new Worker<JobQueuePayload>("ai-lab-jobs", processor, {
    connection: { url: config.redisUrl },
    concurrency: 1,
  })

  worker.on("failed", (job, err) => {
    if (job) {
      repos.jobs.markFailed(job.data.jobId, err instanceof Error ? err.message : String(err))
    }
    console.error({ jobId: job?.data.jobId, err }, "job failed after all retries")
  })

  const closeWorker = async () => {
    await worker.close()
    db.close()
  }

  process.on("SIGTERM", () => void closeWorker())
  process.on("SIGINT", () => void closeWorker())
}
