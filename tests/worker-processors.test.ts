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
