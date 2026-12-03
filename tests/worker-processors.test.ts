import { describe, it, expect, vi, beforeEach } from "vitest"
import { createDatabase } from "../src/db/database.js"
import { createRepositories } from "../src/db/repositories.js"
import { createWorkerProcessor, createCancellationRegistry } from "../src/jobs/worker.js"
import { ApiError } from "../src/errors.js"

// vi.mock() is hoisted — factory must not close over local test variables.
// We use module-level spy holders that tests can reassign via mockImplementation.
const mockChatCompletions = vi.fn()
const mockSynthesize = vi.fn()

vi.mock("../src/clients/llama-client.js", () => ({
  LlamaClient: vi.fn().mockImplementation(() => ({ chatCompletions: mockChatCompletions })),
}))

const mockEnsureModel = vi.fn()
const mockTranscribeFile = vi.fn()
const mockUnloadModel = vi.fn()
const mockDiarizeFile = vi.fn()
vi.mock("../src/clients/whisper-client.js", () => ({
  WhisperClient: vi.fn().mockImplementation(() => ({
    ensureModel: mockEnsureModel,
    transcribeFile: mockTranscribeFile,
    unloadModel: mockUnloadModel,
    diarizeFile: mockDiarizeFile,
  })),
}))

const mockQwenSynthesize = vi.fn()
vi.mock("../src/clients/qwen-tts-client.js", () => ({
  QwenTtsClient: vi.fn().mockImplementation(() => ({ synthesize: mockQwenSynthesize })),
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

// Default fake: acquire-then-run, no VRAM budget enforcement — matches ModelManagerClient.withLease's
// contract (acquire a lease, run fn, release) without actually contacting a model-manager.
function passthroughWithLease(_backend: string, _workload: string, fn: () => Promise<unknown>) {
  return fn()
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("worker processor: chat.completion", () => {
  it("leases llama ('chat') before processing", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    repos.modelAliases.upsert("local/agent", "backend.gguf", ["chat"], "llama")
    const job = repos.jobs.create(project.id, "chat.completion", {
      model: "local/agent", messages: [{ role: "user", content: "hi" }],
    })

    const mockWithLease = vi.fn(passthroughWithLease)
    mockChatCompletions.mockResolvedValue({
      type: "json",
      data: { id: "x", object: "chat.completion", created: 1, model: "backend.gguf", choices: [{ message: { content: "hello" } }] },
    })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { withLease: mockWithLease, status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp",
      cancellations: createCancellationRegistry(),
    })

    await processor({ data: { jobId: job.id, type: "chat.completion" }, id: "q1" } as any)

    expect(mockWithLease).toHaveBeenCalledWith("llama", "chat", expect.any(Function), undefined, job.id)
    const updated = repos.jobs.find(job.id)
    expect(updated?.status).toBe("succeeded")
  })

  it("marks job failed when the llama lease rejects", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    repos.modelAliases.upsert("local/agent", "backend.gguf", ["chat"], "llama")
    const job = repos.jobs.create(project.id, "chat.completion", { model: "local/agent", messages: [] })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { withLease: vi.fn().mockRejectedValue(new Error("timeout")), status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp",
      cancellations: createCancellationRegistry(),
    })

    await processor({ data: { jobId: job.id, type: "chat.completion" }, id: "q1" } as any)

    const updated = repos.jobs.find(job.id)
    expect(updated?.status).toBe("failed")
    expect(updated?.error).toContain("timeout")
  })

  it("resolves the model alias, forwards the backend model to llama, and rewrites the response model back to the public alias", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    repos.modelAliases.upsert("local/agent", "qwen-actual.gguf", ["chat"], "llama")
    const job = repos.jobs.create(project.id, "chat.completion", {
      model: "local/agent", messages: [{ role: "user", content: "hi" }],
    })
    mockChatCompletions.mockResolvedValue({
      type: "json",
      data: {
        id: "chatcmpl-1", object: "chat.completion", created: 1,
        model: "qwen-actual.gguf", choices: [{ message: { content: "hello" } }],
      },
    })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { withLease: vi.fn(passthroughWithLease), status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp",
      cancellations: createCancellationRegistry(),
    })

    await processor({ data: { jobId: job.id, type: "chat.completion" }, id: "q1b" } as any)

    expect(mockChatCompletions).toHaveBeenCalledWith(
      expect.objectContaining({ model: "qwen-actual.gguf" }),
    )
    const updated = repos.jobs.find(job.id)
    expect(updated?.status).toBe("succeeded")
    expect(updated?.result).toMatchObject({
      model: "local/agent",
      choices: [{ message: { content: "hello" } }],
    })
  })

  it("fails the job when the model alias does not exist, without calling llama", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "chat.completion", {
      model: "no-such-alias", messages: [{ role: "user", content: "hi" }],
    })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { withLease: vi.fn(passthroughWithLease), status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp",
      cancellations: createCancellationRegistry(),
    })

    await processor({ data: { jobId: job.id, type: "chat.completion" }, id: "q1c" } as any)

    const updated = repos.jobs.find(job.id)
    expect(updated?.status).toBe("failed")
    expect(updated?.error).toContain("Unknown model")
    expect(mockChatCompletions).not.toHaveBeenCalled()
  })

  it("fails the job when the model lacks the requested capability, without calling llama", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    repos.modelAliases.upsert("local/agent", "qwen-actual.gguf", ["chat"], "llama")
    const job = repos.jobs.create(project.id, "chat.completion", {
      model: "local/agent",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "x" } }],
    })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { withLease: vi.fn(passthroughWithLease), status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp",
      cancellations: createCancellationRegistry(),
    })

    await processor({ data: { jobId: job.id, type: "chat.completion" }, id: "q1d" } as any)

    const updated = repos.jobs.find(job.id)
    expect(updated?.status).toBe("failed")
    expect(updated?.error).toContain("does not support capability: tools")
    expect(mockChatCompletions).not.toHaveBeenCalled()
  })

  it("always forwards stream:false to llama, even if the queued request asked for streaming", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    repos.modelAliases.upsert("local/agent", "qwen-actual.gguf", ["chat"], "llama")
    const job = repos.jobs.create(project.id, "chat.completion", {
      model: "local/agent", messages: [{ role: "user", content: "hi" }], stream: true,
    })
    mockChatCompletions.mockResolvedValue({
      type: "json",
      data: { id: "x", object: "chat.completion", created: 1, model: "qwen-actual.gguf", choices: [] },
    })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { withLease: vi.fn(passthroughWithLease), status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp",
      cancellations: createCancellationRegistry(),
    })

    await processor({ data: { jobId: job.id, type: "chat.completion" }, id: "q1e" } as any)

    expect(mockChatCompletions).toHaveBeenCalledWith(expect.objectContaining({ stream: false }))
    expect(repos.jobs.find(job.id)?.status).toBe("succeeded")
  })

  it("leases qwen ('speech') for voice.clone.speech", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const profile = repos.voiceProfiles.create({
      projectId: project.id, name: "Test", audioPath: "/test.wav", durationSeconds: 5, referenceText: "ref",
    })
    const job = repos.jobs.create(project.id, "voice.clone.speech", {
      voice_id: profile.id, input: "Hello", language: "en", response_format: "wav",
    })

    const mockWithLease = vi.fn(passthroughWithLease)
    const fakeBytes = Buffer.from("fake-audio")
    mockQwenSynthesize.mockResolvedValue({ bytes: fakeBytes, contentType: "audio/wav" })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { withLease: mockWithLease, status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp/voice-profiles",
      cancellations: createCancellationRegistry(),
    })

    await processor({ data: { jobId: job.id, type: "voice.clone.speech" }, id: "q2" } as any)

    expect(mockWithLease).toHaveBeenCalledWith("qwen", "speech", expect.any(Function), undefined, job.id)
  })
})

describe("worker processor: audio.speech provider=qwen", () => {
  let repos: ReturnType<typeof makeRepos>
  let projectId: string
  let mockWithLease: ReturnType<typeof vi.fn>
  let processor: ReturnType<typeof createWorkerProcessor>

  beforeEach(() => {
    repos = makeRepos()
    projectId = repos.projects.create("test").id
    mockWithLease = vi.fn(async (_b: string, _w: string, fn: () => Promise<unknown>) => fn())
    processor = createWorkerProcessor({
      repos,
      modelManager: { withLease: mockWithLease, status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp/ai-lab-test-outputs",
      cancellations: createCancellationRegistry(),
    })
  })

  function createSpeechJob(request: Record<string, unknown>): string {
    return repos.jobs.create(projectId, "audio.speech", request).id
  }

  // Ported from the retired xtts block: the point is that a 503 from the speech
  // backend propagates out of the processor so BullMQ retries, rather than being
  // swallowed into a failed job. Provider-agnostic — qwen is just the carrier now.
  it("re-throws 503 from the backend so BullMQ retries", async () => {
    const profile = repos.voiceProfiles.create({
      projectId, name: "ref", audioPath: "/data/vpc_a.wav",
      durationSeconds: 12, referenceText: "Это референс",
    })
    const jobId = createSpeechJob({ provider: "qwen", voice_id: profile.id,
      speaker_wav: profile.audioPath, input: "hi", language: "ru" })
    mockQwenSynthesize.mockRejectedValueOnce(
      new ApiError("qwen-tts backend is unavailable", 503, "backend_unavailable"),
    )

    await expect(
      processor({ data: { jobId, type: "audio.speech" }, id: "q3" } as any),
    ).rejects.toThrow("qwen-tts backend is unavailable")
  })

  it("passes the profile's reference text to qwen and never transcribes", async () => {
    const profile = repos.voiceProfiles.create({
      projectId, name: "ref", audioPath: "/data/vpc_a.wav",
      durationSeconds: 12, referenceText: "Это референс",
    })
    mockQwenSynthesize.mockResolvedValue({ bytes: Buffer.from("wav"), contentType: "audio/wav" })
    const jobId = createSpeechJob({ provider: "qwen", voice_id: profile.id,
      speaker_wav: profile.audioPath, input: "Привет", language: "ru" })

    await processor({ data: { jobId, type: "audio.speech" } } as any)

    expect(mockQwenSynthesize).toHaveBeenCalledWith({
      text: "Привет",
      referenceAudioPath: "/data/vpc_a.wav",
      referenceText: "Это референс",
      language: "ru",
    })
    expect(mockTranscribeFile).not.toHaveBeenCalled()
    expect(repos.jobs.find(jobId)!.status).toBe("succeeded")
  })

  it("transcribes a profile with no reference text, persists it, then synthesizes", async () => {
    const profile = repos.voiceProfiles.create({
      projectId, name: "ref", audioPath: "/data/vpc_b.wav",
      durationSeconds: 12, referenceText: null,
    })
    mockTranscribeFile.mockResolvedValue({ text: "  Восстановленный текст  ", segments: [] })
    mockQwenSynthesize.mockResolvedValue({ bytes: Buffer.from("wav"), contentType: "audio/wav" })
    const jobId = createSpeechJob({ provider: "qwen", voice_id: profile.id,
      speaker_wav: profile.audioPath, input: "Привет", language: "ru" })

    await processor({ data: { jobId, type: "audio.speech" } } as any)

    expect(repos.voiceProfiles.find(profile.id)!.referenceText).toBe("Восстановленный текст")
    expect(mockQwenSynthesize).toHaveBeenCalledWith(
      expect.objectContaining({ referenceText: "Восстановленный текст" }),
    )
  })

  it("takes the speaches lease before the qwen lease, never nested", async () => {
    const profile = repos.voiceProfiles.create({
      projectId, name: "ref", audioPath: "/data/vpc_c.wav",
      durationSeconds: 12, referenceText: null,
    })
    const leaseOrder: string[] = []
    mockWithLease.mockImplementation(async (backend: string, _workload: string, fn: () => Promise<unknown>) => {
      leaseOrder.push(`enter:${backend}`)
      const out = await fn()
      leaseOrder.push(`exit:${backend}`)
      return out
    })
    mockTranscribeFile.mockResolvedValue({ text: "текст", segments: [] })
    mockQwenSynthesize.mockResolvedValue({ bytes: Buffer.from("wav"), contentType: "audio/wav" })
    const jobId = createSpeechJob({ provider: "qwen", voice_id: profile.id,
      speaker_wav: profile.audioPath, input: "Привет", language: "ru" })

    await processor({ data: { jobId, type: "audio.speech" } } as any)

    // Calling speaches inside a held qwen lease would evict the backend the lease
    // is protecting, so the speaches lease must close before the qwen one opens.
    expect(leaseOrder).toEqual([
      "enter:speaches", "exit:speaches", "enter:qwen", "exit:qwen",
    ])
  })

  it("fails the job when a missing reference text cannot be recovered", async () => {
    const profile = repos.voiceProfiles.create({
      projectId, name: "ref", audioPath: "/data/vpc_d.wav",
      durationSeconds: 12, referenceText: null,
    })
    mockTranscribeFile.mockResolvedValue({ text: "   ", segments: [] })
    const jobId = createSpeechJob({ provider: "qwen", voice_id: profile.id,
      speaker_wav: profile.audioPath, input: "Привет", language: "ru" })

    await processor({ data: { jobId, type: "audio.speech" } } as any)

    const job = repos.jobs.find(jobId)!
    expect(job.status).toBe("failed")
    expect(job.error).toContain(profile.id)
    // No silent x_vector_only fallback — that mode sounds noticeably worse.
    expect(mockQwenSynthesize).not.toHaveBeenCalled()
  })

  it("fails a qwen job that carries no voice_id", async () => {
    const jobId = createSpeechJob({ provider: "qwen",
      speaker_wav: "/data/loose.wav", input: "Привет", language: "ru" })

    await processor({ data: { jobId, type: "audio.speech" } } as any)

    expect(repos.jobs.find(jobId)!.status).toBe("failed")
    expect(mockQwenSynthesize).not.toHaveBeenCalled()
  })

  it("fails a job referencing another project's voice profile, without calling qwen or writing that project's reference text", async () => {
    const otherProjectId = repos.projects.create("other-project").id
    const foreignProfile = repos.voiceProfiles.create({
      projectId: otherProjectId, name: "foreign", audioPath: "/data/vpc_foreign.wav",
      durationSeconds: 12, referenceText: null,
    })
    // If the cross-project guard were missing, the missing-reference-text recovery
    // path would call this and then persist the result onto the other project's row.
    mockTranscribeFile.mockResolvedValue({ text: "should never be used", segments: [] })
    const jobId = createSpeechJob({ provider: "qwen", voice_id: foreignProfile.id,
      speaker_wav: foreignProfile.audioPath, input: "Привет", language: "ru" })

    await processor({ data: { jobId, type: "audio.speech" } } as any)

    const job = repos.jobs.find(jobId)!
    expect(job.status).toBe("failed")
    // Same wording as a genuinely missing profile — must not confirm the foreign
    // profile's existence to a caller in a different project.
    expect(job.error).toBe(`Voice profile not found: ${foreignProfile.id}`)
    expect(mockQwenSynthesize).not.toHaveBeenCalled()
    expect(mockTranscribeFile).not.toHaveBeenCalled()
    expect(repos.voiceProfiles.find(foreignProfile.id)!.referenceText).toBeNull()
  })
})

// voice.clone.speech resolves the qwen reference text through a separate code path
// from audio.speech (an if/else around `audio`, not an early-return branch), so the
// lease-ordering guarantee needs its own proof here — the audio.speech test above
// does not exercise this branch.
describe("worker processor: voice.clone.speech provider=qwen", () => {
  it("resolves reference text via speaches before the qwen lease, never nested, and persists it", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const profile = repos.voiceProfiles.create({
      projectId: project.id, name: "ref", audioPath: "/data/vpc_e.wav",
      durationSeconds: 12, referenceText: null,
    })
    const job = repos.jobs.create(project.id, "voice.clone.speech", {
      voice_id: profile.id, provider: "qwen", input: "Привет", language: "ru",
    })

    const leaseOrder: string[] = []
    const mockWithLease = vi.fn(async (backend: string, _workload: string, fn: () => Promise<unknown>) => {
      leaseOrder.push(`enter:${backend}`)
      const out = await fn()
      leaseOrder.push(`exit:${backend}`)
      return out
    })
    mockTranscribeFile.mockResolvedValue({ text: "  Клон-референс  ", segments: [] })
    mockQwenSynthesize.mockResolvedValue({ bytes: Buffer.from("wav"), contentType: "audio/wav" })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { withLease: mockWithLease, status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp/ai-lab-test-outputs",
      cancellations: createCancellationRegistry(),
    })

    await processor({ data: { jobId: job.id, type: "voice.clone.speech" } } as any)

    // Same reasoning as the audio.speech case: speaches would evict qwen if called
    // from inside its lease, so the speaches lease must fully close first.
    expect(leaseOrder).toEqual(["enter:speaches", "exit:speaches", "enter:qwen", "exit:qwen"])
    expect(repos.voiceProfiles.find(profile.id)!.referenceText).toBe("Клон-референс")
    expect(mockQwenSynthesize).toHaveBeenCalledWith(
      expect.objectContaining({ referenceText: "Клон-референс", referenceAudioPath: "/data/vpc_e.wav" }),
    )
    expect(repos.jobs.find(job.id)!.status).toBe("succeeded")
  })

  it("fails when the voice profile belongs to a different project than the job, without calling qwen", async () => {
    const repos = makeRepos()
    const projectA = repos.projects.create("project-a")
    const projectB = repos.projects.create("project-b")
    const foreignProfile = repos.voiceProfiles.create({
      projectId: projectA.id, name: "foreign", audioPath: "/data/vpc_foreign2.wav",
      durationSeconds: 12, referenceText: null,
    })
    // Job belongs to project B, but references project A's profile — this is the
    // cross-project access POST /v1/jobs allows unless worker.ts checks ownership
    // itself (job-routes.ts only maps the job type to a scope, not to a project).
    const job = repos.jobs.create(projectB.id, "voice.clone.speech", {
      voice_id: foreignProfile.id, provider: "qwen", input: "Привет", language: "ru",
    })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { withLease: vi.fn(passthroughWithLease), status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp/ai-lab-test-outputs",
      cancellations: createCancellationRegistry(),
    })

    await processor({ data: { jobId: job.id, type: "voice.clone.speech" } } as any)

    const updated = repos.jobs.find(job.id)!
    expect(updated.status).toBe("failed")
    // Same wording as a genuinely missing profile — must not confirm the foreign
    // profile's existence to a caller in a different project.
    expect(updated.error).toBe(`Voice profile not found: ${foreignProfile.id}`)
    expect(mockQwenSynthesize).not.toHaveBeenCalled()
  })
})

describe("worker processor: audio.transcription", () => {
  function makeProcessor(
    repos: ReturnType<typeof makeRepos>,
    withLease: (backend: string, workload: string, fn: () => Promise<unknown>) => Promise<unknown> = passthroughWithLease,
  ) {
    return createWorkerProcessor({
      repos,
      modelManager: { status: vi.fn(), withLease: vi.fn(withLease) } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp/ai-lab-test-outputs",
      cancellations: createCancellationRegistry(),
    })
  }

  it("resolves the model alias and transcribes a single short chunk", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    repos.modelAliases.upsert("local/whisper", "Systran/faster-whisper-large-v3", ["stt"], "whisper")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", model: "local/whisper",
    })

    mockProbeAudio.mockResolvedValue({ durationSec: 50, silencePoints: [] })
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
    mockProbeAudio.mockResolvedValue({ durationSec: 50, silencePoints: [] })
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
    mockProbeAudio.mockResolvedValue({ durationSec: 200, silencePoints: [] }) // -> [0,70],[70,140],[140,200]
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

  // Root cause of job_bGkzz7LumVi9 (2026-08-21): chunk 25 of 25 was pure silence, silero VAD
  // returned no clip timestamps, faster-whisper raised, speaches answered 500, and the 422 the
  // client derives from that escaped this loop — discarding 24 chunks that had already
  // transcribed fine. A pause inside a recording is not a reason to lose the recording.
  it("skips a silent chunk and keeps transcribing the rest", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 200, silencePoints: [] }) // -> 3 chunks
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile
      .mockResolvedValueOnce({ text: "one", segments: [{ start: 0, end: 5, text: "one" }] })
      .mockRejectedValueOnce(new ApiError(
      "STT backend could not transcribe this audio — most likely it contains no detectable speech (music-only or silent recording). The backend itself is up.",
      422,
      "no_speech_detected",
    ))
      .mockResolvedValueOnce({ text: "three", segments: [{ start: 0, end: 5, text: "three" }] })

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q-silent" } as any)

    expect(mockTranscribeFile).toHaveBeenCalledTimes(3)
    const row = repos.jobs.find(job.id)
    expect(row?.status).toBe("succeeded")
    expect((row?.result as { text: string }).text).toBe("one three")
  })

  it("fails with no_speech_detected only when every chunk is silent", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 200, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile
      .mockRejectedValueOnce(new ApiError(
      "STT backend could not transcribe this audio — most likely it contains no detectable speech (music-only or silent recording). The backend itself is up.",
      422,
      "no_speech_detected",
    ))
      .mockRejectedValueOnce(new ApiError(
      "STT backend could not transcribe this audio — most likely it contains no detectable speech (music-only or silent recording). The backend itself is up.",
      422,
      "no_speech_detected",
    ))
      .mockRejectedValueOnce(new ApiError(
      "STT backend could not transcribe this audio — most likely it contains no detectable speech (music-only or silent recording). The backend itself is up.",
      422,
      "no_speech_detected",
    ))

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q-allsilent" } as any)

    expect(mockTranscribeFile).toHaveBeenCalledTimes(3)
    const row = repos.jobs.find(job.id)
    expect(row?.status).toBe("failed")
    expect(row?.error).toMatch(/no detectable speech/)
  })

  it("keeps the partial transcript when a chunk fails for a non-silence reason", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 200, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile
      .mockResolvedValueOnce({ text: "one", segments: [{ start: 0, end: 5, text: "one" }] })
      .mockRejectedValueOnce(new ApiError("STT backend returned HTTP 502", 502, "backend_bad_response"))

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q-partial" } as any)

    // Stops at the failure — no point burning GPU on the remaining chunks.
    expect(mockTranscribeFile).toHaveBeenCalledTimes(2)
    const row = repos.jobs.find(job.id)
    // Still `failed`: a truncated transcript reported as success would be summarized as if
    // it were the whole meeting.
    expect(row?.status).toBe("failed")
    const result = row?.result as { text: string; partial: boolean; failed_at_chunk: number }
    expect(result.text).toBe("one")
    expect(result.partial).toBe(true)
    expect(result.failed_at_chunk).toBe(1)
  })

  it("re-throws a 503 mid-transcription so BullMQ retries, without finalizing the job", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 200, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile
      .mockResolvedValueOnce({ text: "one", segments: [] })
      .mockRejectedValueOnce(new ApiError("STT backend is unavailable", 503, "backend_unavailable"))

    await expect(
      makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q-503" } as any),
    ).rejects.toThrow(/unavailable/)

    // The retry redoes the whole file, so nothing is finalized here.
    expect(repos.jobs.find(job.id)?.status).not.toBe("failed")
  })

  it("leases transcribe then diarize, and never restarts speaches by hand", async () => {
    const calls: string[] = []
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    })

    const processor = createWorkerProcessor({
      repos,
      modelManager: {
        status: vi.fn(),
        activate: vi.fn(),
        restart: vi.fn(async () => { calls.push("restart") }),
        withLease: vi.fn(async (_backend: string, workload: string, fn: () => Promise<unknown>) => {
          calls.push(`lease:${workload}`)
          return fn()
        }),
      } as any,
      llamaBaseUrl: "http://llama",
      whisperBaseUrl: "http://whisper",
      fishSpeechBaseUrl: "http://fish",
      qwenTtsBaseUrl: "http://qwen-tts",
      uploadsDir: "/tmp",
      voiceProfilesDir: "/tmp",
      cancellations: createCancellationRegistry(),
    })

    await processor({ data: { jobId: job.id, type: "audio.transcription" }, id: "q-diarize" } as any)

    expect(calls).toContain("lease:transcribe")
    expect(calls).toContain("lease:diarize")
    expect(calls).not.toContain("restart")
    expect(repos.jobs.find(job.id)?.status).toBe("succeeded")
  })

  it("degrades gracefully when diarization fails", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 50, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockResolvedValue({ text: "hi", segments: [{ start: 0, end: 4, text: "hi" }] })
    mockDiarizeFile.mockRejectedValue(new Error("CUDA out of memory"))

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q5" } as any)

    const dbJob = repos.jobs.find(job.id)
    expect(dbJob?.status).toBe("succeeded")
    const result = dbJob?.result as { text: string; diarization_skipped?: boolean; diarization_error?: string }
    expect(result.text).toBe("hi")
    expect(result.diarization_skipped).toBe(true)
    expect(result.diarization_error).toContain("out of memory")
  })

  it("degrades gracefully when the diarize lease is rejected (transcript still returned)", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 50, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockResolvedValue({ text: "hi", segments: [{ start: 0, end: 4, text: "hi" }] })

    // Simulates a budget-driven 503: the transcribe lease succeeds, but diarize doesn't fit
    // on top of a resident transcribe and the lease call itself rejects.
    const processor = makeProcessor(repos, async (_backend, workload, fn) => {
      if (workload === "diarize") {
        throw new Error("Backend did not become ready after restart")
      }
      return fn()
    })

    await processor({ data: { jobId: job.id, type: "audio.transcription" }, id: "q5b" } as any)

    const dbJob = repos.jobs.find(job.id)
    expect(dbJob?.status).toBe("succeeded")
    const result = dbJob?.result as { text: string; diarization_skipped?: boolean; diarization_error?: string }
    expect(result.text).toBe("hi")
    expect(result.diarization_skipped).toBe(true)
    expect(result.diarization_error).toContain("did not become ready")
    expect(mockDiarizeFile).not.toHaveBeenCalled()
  })

  // A cancellation surfacing mid-diarization must not be swallowed as "degrade
  // gracefully": that would let the job fall through to markSucceeded with a real
  // (diarization-less) transcript even though the user cancelled it. It must take
  // the same discard()+unlink()+rethrow path as any other cancelled attempt.
  it("does not degrade a cancellation during diarization into a successful result", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 50, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockResolvedValue({ text: "hi", segments: [{ start: 0, end: 4, text: "hi" }] })

    const cancellations = createCancellationRegistry()
    // Simulates the abort landing inside whisper.diarizeFile, wrapped as a 503
    // ApiError the same way the real client wraps an in-flight AbortError.
    mockDiarizeFile.mockImplementation(async () => {
      cancellations.cancel(job.id)
      throw new ApiError("The user aborted a request.", 503, "backend_unavailable")
    })

    const discard = vi.fn()
    const processor = createWorkerProcessor({
      repos,
      modelManager: { status: vi.fn(), withLease: vi.fn(passthroughWithLease) } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp/ai-lab-test-outputs",
      cancellations,
    })

    await expect(
      processor({ data: { jobId: job.id, type: "audio.transcription" }, id: "q-diar-cancel", discard } as any),
    ).rejects.toThrow()

    expect(discard).toHaveBeenCalledTimes(1)
    // Never finalized as succeeded here — a real cancellation additionally flips the
    // row via markCancelled in a separate process (route), covered in database.test.ts.
    expect(repos.jobs.find(job.id)?.status).not.toBe("succeeded")
  })

  // C1: the processor's own entry guard (src/jobs/worker.ts). recordFailedAttempt
  // deliberately leaves a failed attempt's row `running` between backoff attempts
  // (the 2026-08-17 incident fix, database.test.ts covers markRunning's guard in
  // isolation) — this is the same hole exercised end-to-end through the processor:
  // a row cancelled in that window must not be resurrected by the retry BullMQ
  // hands back, and no work should happen for it at all.
  it("discards a retry attempt instead of resurrecting a row cancelled between attempts", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    })
    repos.jobs.markRunning(job.id) // attempt 1 starts
    repos.jobs.markCancelled(job.id) // cancelled while attempt 1 waits out its backoff

    const discard = vi.fn()
    await makeProcessor(repos)(
      { data: { jobId: job.id, type: "audio.transcription" }, id: "q-retry-cancel", discard } as any,
    )

    expect(discard).toHaveBeenCalledTimes(1)
    expect(mockTranscribeFile).not.toHaveBeenCalled()
    expect(repos.jobs.find(job.id)?.status).toBe("cancelled")
  })

  // The guard must not become a general "no restarting a running job" rule — an
  // ordinary retry (nothing cancelled) has to keep actually running the job, not
  // just avoid throwing.
  it("lets an ordinary retry run the job when nothing was cancelled", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    })
    repos.jobs.markRunning(job.id) // attempt 1, left running by recordFailedAttempt
    mockProbeAudio.mockResolvedValue({ durationSec: 50, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockResolvedValue({ text: "hi", segments: [] })

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q-retry-ok" } as any)

    expect(mockTranscribeFile).toHaveBeenCalledTimes(1)
    expect(repos.jobs.find(job.id)?.status).toBe("succeeded")
  })

  it("offsets segment timestamps by chunk start across chunks (with diarization)", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 200, silencePoints: [] }) // -> [0,70],[70,140],[140,200]
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile
      .mockResolvedValueOnce({ text: "one", segments: [{ start: 1, end: 5, text: "one" }] })
      .mockResolvedValueOnce({ text: "two", segments: [{ start: 2, end: 6, text: "two" }] })
      .mockResolvedValueOnce({ text: "three", segments: [{ start: 3, end: 7, text: "three" }] })
    mockDiarizeFile.mockResolvedValue([{ start: 0, end: 200, speaker: "SPEAKER_00" }])

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q6" } as any)

    const result = repos.jobs.find(job.id)?.result as { segments: { start: number; text: string }[] }
    // second chunk starts at 70, so its segment (local start 2) must be at absolute 72
    const second = result.segments.find((s) => s.text === "two")
    expect(second?.start).toBe(72)
    const third = result.segments.find((s) => s.text === "three")
    expect(third?.start).toBe(143)
  })

  it("offsets word timestamps by chunk start and returns them with speakers", async () => {
    const repos = makeRepos()
    const project = repos.projects.create("test")
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 200, silencePoints: [] }) // -> [0,70],[70,140],[140,200]
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile
      .mockResolvedValueOnce({ text: "one", segments: [{ start: 1, end: 5, text: " one", words: [{ start: 1, end: 5, word: " one" }] }] })
      .mockResolvedValueOnce({ text: "two", segments: [{ start: 2, end: 6, text: " two", words: [{ start: 2, end: 6, word: " two" }] }] })
      .mockResolvedValueOnce({ text: "three", segments: [] })
    mockDiarizeFile.mockResolvedValue([{ start: 0, end: 200, speaker: "SPEAKER_00" }])

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q-words" } as any)

    const result = repos.jobs.find(job.id)?.result as { segments: { text: string; words?: unknown[] }[] }
    const second = result.segments.find((s) => s.text === " two")
    expect(second?.words).toEqual([{ start: 72, end: 76, word: " two", speaker: "SPEAKER_00" }])
  })
})
