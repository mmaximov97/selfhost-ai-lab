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
import { mergeTranscriptWithDiarization, type AnnotatedSegment } from "./diarization.js"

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
          const model = req.model ?? "Systran/faster-whisper-large-v3"
          await whisper.ensureModel(model)
          const ext = path.extname(req.filename ?? req.filePath) || ".bin"
          const audioFilename = `audio${ext}`
          const transcript = await whisper.transcribeFile(req.filePath, audioFilename, model, req.language, req.vad_filter ?? true)

          let result: { text: string; segments?: AnnotatedSegment[] } = { text: transcript.text }
          if (req.diarize) {
            const diarizationSegments = await whisper.diarizeFile(req.filePath, audioFilename)
            result = {
              text: transcript.text,
              segments: mergeTranscriptWithDiarization(transcript.segments, diarizationSegments),
            }
          }

          await fs.unlink(req.filePath).catch(() => {})
          repos.jobs.markSucceeded(jobId, result)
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
