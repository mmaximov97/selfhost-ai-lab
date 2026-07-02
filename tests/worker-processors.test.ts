import { describe, it, expect, vi, beforeEach } from "vitest"
import { createDatabase } from "../src/db/database.js"
import { createRepositories } from "../src/db/repositories.js"
import { createWorkerProcessor } from "../src/jobs/worker.js"
import { ApiError } from "../src/errors.js"
import { DEFAULT_XTTS_SETTINGS } from "../src/clients/xtts-client.js"

// vi.mock() is hoisted — factory must not close over local test variables.
// We use module-level spy holders that tests can reassign via mockImplementation.
const mockChatCompletions = vi.fn()
const mockSynthesize = vi.fn()
const mockSetSettings = vi.fn()

vi.mock("../src/clients/llama-client.js", () => ({
  LlamaClient: vi.fn().mockImplementation(() => ({ chatCompletions: mockChatCompletions })),
}))

vi.mock("../src/clients/xtts-client.js", async (importActual) => {
  const actual = await importActual<typeof import("../src/clients/xtts-client.js")>()
  return {
    ...actual,
    XttsClient: vi.fn().mockImplementation(() => ({
      synthesize: mockSynthesize,
      setSettings: mockSetSettings,
    })),
  }
})

const mockEnsureModel = vi.fn()
const mockTranscribeFile = vi.fn()
const mockUnloadModel = vi.fn()
const mockDiarizeFile = vi.fn()
// modelManager.restart — used by the diarize path to reclaim VRAM before diarizing
const mockRestart = vi.fn()
vi.mock("../src/clients/whisper-client.js", () => ({
  WhisperClient: vi.fn().mockImplementation(() => ({
    ensureModel: mockEnsureModel,
    transcribeFile: mockTranscribeFile,
    unloadModel: mockUnloadModel,
    diarizeFile: mockDiarizeFile,
  })),
}))

// vi.hoisted ensures these are initialized before vi.mock factories run (factory uses them
// directly in the return value, not inside a lazy nested closure like the other mocks).
const { mockProbeAudio, mockExtractChunk } = vi.hoisted(() => ({
  mockProbeAudio: vi.fn(),
  mockExtractChunk: vi.fn(),
}))
vi.mock("../src/jobs/audio-chunker.js", async (importActual) => {
  const actual = await importActual<typeof import("../src/jobs/audio-chunker.js")>()
  return { ...actual, probeAudio: mockProbeAudio, extractChunk: mockExtractChunk }
})

function makeRepos() {
  return createRepositories(createDatabase(":memory:"))
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("worker processor: chat.completion", () => {
  it("calls modelManager.activate('llama') before processing", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "chat.completion", {
      model: "local/agent", messages: [{ role: "user", content: "hi" }],
    })

    const mockActivate = vi.fn().mockResolvedValue(undefined)
    mockChatCompletions.mockResolvedValue({ type: "json", data: { choices: [{ message: { content: "hello" } }] } })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { activate: mockActivate, status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      xttsBaseUrl: "http://xtts:8082",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      voiceProfilesDir: "/tmp",
    })

    await processor({ data: { jobId: job.id, type: "chat.completion" }, id: "q1" } as any)

    expect(mockActivate).toHaveBeenCalledWith("llama")
    const updated = repos.jobs.find(job.id)
    expect(updated?.status).toBe("succeeded")
  })

  it("marks job failed when modelManager.activate throws", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "chat.completion", { model: "x", messages: [] })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { activate: vi.fn().mockRejectedValue(new Error("timeout")), status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      xttsBaseUrl: "http://xtts:8082",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      voiceProfilesDir: "/tmp",
    })

    await processor({ data: { jobId: job.id, type: "chat.completion" }, id: "q1" } as any)

    const updated = repos.jobs.find(job.id)
    expect(updated?.status).toBe("failed")
    expect(updated?.error).toContain("timeout")
  })

  it("calls modelManager.activate('xtts') for voice.clone.speech", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const profile = repos.voiceProfiles.create({
      projectId: project.id, name: "Test", audioPath: "/test.wav", durationSeconds: 5, referenceText: null,
    })
    const job = repos.jobs.create(project.id, "voice.clone.speech", {
      voice_id: profile.id, input: "Hello", language: "en", response_format: "wav",
    })

    const mockActivate = vi.fn().mockResolvedValue(undefined)
    const fakeBytes = Buffer.from("fake-audio")
    mockSynthesize.mockResolvedValue({ bytes: fakeBytes, contentType: "audio/wav" })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { activate: mockActivate, status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      xttsBaseUrl: "http://xtts:8082",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      voiceProfilesDir: "/tmp/voice-profiles",
    })

    await processor({ data: { jobId: job.id, type: "voice.clone.speech" }, id: "q2" } as any)

    expect(mockActivate).toHaveBeenCalledWith("xtts")
  })
})

describe("worker processor: audio.speech", () => {
  function makeProcessor(repos: ReturnType<typeof makeRepos>, activate = vi.fn().mockResolvedValue(undefined)) {
    return createWorkerProcessor({
      repos,
      modelManager: { activate, status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      xttsBaseUrl: "http://xtts:8082",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      voiceProfilesDir: "/tmp/ai-lab-test-outputs",
    })
  }

  it("activates xtts, sets merged settings, synthesizes with speaker_wav", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.speech", {
      provider: "xtts", speaker_wav: "/p.wav", input: "Привет", language: "ru", temperature: 0.8,
    })
    const activate = vi.fn().mockResolvedValue(undefined)
    mockSetSettings.mockResolvedValue(undefined)
    mockSynthesize.mockResolvedValue({ bytes: Buffer.from("wav"), contentType: "audio/wav" })

    await makeProcessor(repos, activate)({ data: { jobId: job.id, type: "audio.speech" }, id: "q1" } as any)

    expect(activate).toHaveBeenCalledWith("xtts")
    expect(mockSetSettings).toHaveBeenCalledWith(
      expect.objectContaining({ temperature: 0.8, speed: DEFAULT_XTTS_SETTINGS.speed }),
    )
    expect(mockSynthesize).toHaveBeenCalledWith(
      expect.objectContaining({ text: "Привет", speakerWavPath: "/p.wav", language: "ru" }),
    )
    expect(repos.jobs.find(job.id)?.status).toBe("succeeded")
  })

  it("falls back to defaults when no overrides are given (no leak)", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.speech", {
      provider: "xtts", speaker_wav: "/p.wav", input: "hi", language: "ru",
    })
    mockSetSettings.mockResolvedValue(undefined)
    mockSynthesize.mockResolvedValue({ bytes: Buffer.from("wav"), contentType: "audio/wav" })

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.speech" }, id: "q2" } as any)

    expect(mockSetSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        temperature: DEFAULT_XTTS_SETTINGS.temperature,
        speed: DEFAULT_XTTS_SETTINGS.speed,
        repetition_penalty: DEFAULT_XTTS_SETTINGS.repetition_penalty,
      }),
    )
  })

  it("re-throws 503 from the backend so BullMQ retries", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.speech", {
      provider: "xtts", speaker_wav: "/p.wav", input: "hi", language: "ru",
    })
    mockSetSettings.mockRejectedValue(new ApiError("XTTS backend is unavailable", 503, "backend_unavailable"))

    await expect(
      makeProcessor(repos)({ data: { jobId: job.id, type: "audio.speech" }, id: "q3" } as any),
    ).rejects.toThrow("XTTS backend is unavailable")
  })
})

describe("worker processor: audio.transcription", () => {
  function makeProcessor(repos: ReturnType<typeof makeRepos>) {
    return createWorkerProcessor({
      repos,
      modelManager: { activate: vi.fn().mockResolvedValue(undefined), status: vi.fn(), restart: mockRestart } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      xttsBaseUrl: "http://xtts:8082",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      voiceProfilesDir: "/tmp/ai-lab-test-outputs",
    })
  }

  it("resolves the model alias and transcribes a single short chunk", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    repos.modelAliases.upsert("local/whisper", "Systran/faster-whisper-large-v3", ["stt"], "whisper")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", model: "local/whisper",
    })

    mockProbeAudio.mockResolvedValue({ durationSec: 90, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockResolvedValue({ text: "hello world", segments: [{ start: 0, end: 2, text: "hello world" }] })

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q1" } as any)

    expect(mockEnsureModel).toHaveBeenCalledWith("Systran/faster-whisper-large-v3")
    expect(mockTranscribeFile).toHaveBeenCalledTimes(1)
    const result = repos.jobs.find(job.id)?.result as { text: string }
    expect(result.text).toBe("hello world")
  })

  it("defaults to large-v3 when no alias matches", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 90, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockResolvedValue({ text: "x", segments: [] })

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q2" } as any)

    expect(mockEnsureModel).toHaveBeenCalledWith("Systran/faster-whisper-large-v3")
  })

  it("concatenates text and offsets segment timestamps across chunks", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 300, silencePoints: [] }) // -> [0,120],[120,240],[240,300]
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile
      .mockResolvedValueOnce({ text: "one", segments: [{ start: 0, end: 5, text: "one" }] })
      .mockResolvedValueOnce({ text: "two", segments: [{ start: 0, end: 5, text: "two" }] })
      .mockResolvedValueOnce({ text: "three", segments: [{ start: 0, end: 5, text: "three" }] })

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q3" } as any)

    expect(mockTranscribeFile).toHaveBeenCalledTimes(3)
    const result = repos.jobs.find(job.id)?.result as { text: string }
    expect(result.text).toBe("one two three")
    expect(repos.jobs.find(job.id)?.status).toBe("succeeded")
  })

  it("restarts speaches before diarizing and merges speakers", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    })
    const callOrder: string[] = []
    mockProbeAudio.mockResolvedValue({ durationSec: 90, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockImplementation(async () => {
      callOrder.push("transcribe")
      return { text: "hi", segments: [{ start: 0, end: 4, text: "hi" }] }
    })
    mockRestart.mockImplementation(async () => { callOrder.push("restart") })
    mockDiarizeFile.mockImplementation(async () => {
      callOrder.push("diarize")
      return [{ start: 0, end: 4, speaker: "SPEAKER_00" }]
    })

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q4" } as any)

    expect(callOrder).toEqual(["transcribe", "restart", "diarize"])
    expect(mockRestart).toHaveBeenCalledWith("speaches")
    const result = repos.jobs.find(job.id)?.result as { segments: { speaker: string | null }[] }
    expect(result.segments[0].speaker).toBe("SPEAKER_00")
  })

  it("degrades gracefully when diarization fails", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 90, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockResolvedValue({ text: "hi", segments: [{ start: 0, end: 4, text: "hi" }] })
    mockRestart.mockResolvedValue(undefined)
    mockDiarizeFile.mockRejectedValue(new Error("CUDA out of memory"))

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q5" } as any)

    const dbJob = repos.jobs.find(job.id)
    expect(dbJob?.status).toBe("succeeded")
    const result = dbJob?.result as { text: string; diarization_skipped?: boolean; diarization_error?: string }
    expect(result.text).toBe("hi")
    expect(result.diarization_skipped).toBe(true)
    expect(result.diarization_error).toContain("out of memory")
  })

  it("degrades gracefully when the speaches restart fails (transcript still returned)", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 90, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockResolvedValue({ text: "hi", segments: [{ start: 0, end: 4, text: "hi" }] })
    mockRestart.mockRejectedValue(new Error("Backend did not become ready after restart"))

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q5b" } as any)

    const dbJob = repos.jobs.find(job.id)
    expect(dbJob?.status).toBe("succeeded")
    const result = dbJob?.result as { text: string; diarization_skipped?: boolean; diarization_error?: string }
    expect(result.text).toBe("hi")
    expect(result.diarization_skipped).toBe(true)
    expect(result.diarization_error).toContain("did not become ready")
    expect(mockDiarizeFile).not.toHaveBeenCalled()
  })

  it("offsets segment timestamps by chunk start across chunks (with diarization)", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 300, silencePoints: [] }) // -> [0,120],[120,240],[240,300]
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile
      .mockResolvedValueOnce({ text: "one", segments: [{ start: 1, end: 5, text: "one" }] })
      .mockResolvedValueOnce({ text: "two", segments: [{ start: 2, end: 6, text: "two" }] })
      .mockResolvedValueOnce({ text: "three", segments: [{ start: 3, end: 7, text: "three" }] })
    mockRestart.mockResolvedValue(undefined)
    mockDiarizeFile.mockResolvedValue([{ start: 0, end: 300, speaker: "SPEAKER_00" }])

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q6" } as any)

    const result = repos.jobs.find(job.id)?.result as { segments: { start: number; text: string }[] }
    // second chunk starts at 120, so its segment (local start 2) must be at absolute 122
    const second = result.segments.find((s) => s.text === "two")
    expect(second?.start).toBe(122)
    const third = result.segments.find((s) => s.text === "three")
    expect(third?.start).toBe(243)
  })
})
