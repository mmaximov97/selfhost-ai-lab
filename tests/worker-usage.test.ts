import { describe, it, expect, vi, beforeEach } from "vitest"
import { createDatabase } from "../src/db/database.js"
import { createRepositories } from "../src/db/repositories.js"
import { createWorkerProcessor, createCancellationRegistry } from "../src/jobs/worker.js"
import { ApiError } from "../src/errors.js"

// Same mocking style as worker-processors.test.ts: the clients are stubbed at the
// module boundary, the repositories are real (in-memory SQLite), because what is
// under test here is exactly what lands in the usage_events table.
const mockChatCompletions = vi.fn()
vi.mock("../src/clients/llama-client.js", () => ({
  LlamaClient: vi.fn().mockImplementation(() => ({ chatCompletions: mockChatCompletions })),
}))

const mockEnsureModel = vi.fn()
const mockTranscribeFile = vi.fn()
const mockDiarizeFile = vi.fn()
vi.mock("../src/clients/whisper-client.js", () => ({
  WhisperClient: vi.fn().mockImplementation(() => ({
    ensureModel: mockEnsureModel,
    transcribeFile: mockTranscribeFile,
    diarizeFile: mockDiarizeFile,
  })),
}))

const mockQwenSynthesize = vi.fn()
vi.mock("../src/clients/qwen-tts-client.js", () => ({
  QwenTtsClient: vi.fn().mockImplementation(() => ({ synthesize: mockQwenSynthesize })),
}))

const { mockProbeAudio, mockExtractChunk } = vi.hoisted(() => ({
  mockProbeAudio: vi.fn(),
  mockExtractChunk: vi.fn(),
}))
vi.mock("../src/jobs/audio-chunker.js", async (importActual) => {
  const actual = await importActual<typeof import("../src/jobs/audio-chunker.js")>()
  return { ...actual, probeAudio: mockProbeAudio, extractChunk: mockExtractChunk }
})

/** Minimal canonical WAV of `seconds` at 24 kHz mono — what qwen-tts returns. */
function makeWav(seconds: number): Buffer {
  const sampleRate = 24000
  const blockAlign = 2
  const dataSize = Math.round(seconds * sampleRate) * blockAlign
  const buf = Buffer.alloc(44 + dataSize)
  buf.write("RIFF", 0, "ascii")
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write("WAVE", 8, "ascii")
  buf.write("fmt ", 12, "ascii")
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * blockAlign, 28)
  buf.writeUInt16LE(blockAlign, 32)
  buf.writeUInt16LE(16, 34)
  buf.write("data", 36, "ascii")
  buf.writeUInt32LE(dataSize, 40)
  return buf
}

function makeRepos() {
  return createRepositories(createDatabase(":memory:"))
}

/** A project with a key: usage_events.api_key_id is a NOT NULL foreign key, so a
 *  worker-written row is only attributable if the queue payload carried the key. */
function seedProject(repos: ReturnType<typeof makeRepos>, name = "acct") {
  const project = repos.projects.create(name)
  const key = repos.apiKeys.create({
    projectId: project.id,
    name: "worker key",
    prefix: `ailab_${name}`,
    keyHash: "sha256:abc",
    scopes: ["chat", "stt", "tts", "voice_clone"],
    rateLimitPerMinute: 60,
    concurrencyLimit: 2,
  })
  return { projectId: project.id, apiKeyId: key.id }
}

function passthroughWithLease(_backend: string, _workload: string, fn: () => Promise<unknown>) {
  return fn()
}

function makeProcessor(
  repos: ReturnType<typeof makeRepos>,
  withLease: (backend: string, workload: string, fn: () => Promise<unknown>) => unknown =
    vi.fn(passthroughWithLease),
) {
  return createWorkerProcessor({
    repos,
    modelManager: { withLease, status: vi.fn() } as never,
    llamaBaseUrl: "http://llama:8081",
    whisperBaseUrl: "http://speaches:8000",
    fishSpeechBaseUrl: "http://fish-speech:8080",
    qwenTtsBaseUrl: "http://qwen-tts:8100",
    uploadsDir: "/tmp/ai-lab-test-uploads",
    voiceProfilesDir: "/tmp/ai-lab-test-outputs",
    cancellations: createCancellationRegistry(),
  })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe("worker: lease events carry the job they were taken for", () => {
  it("passes the job id to every lease of a transcription with diarization", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    const job = repos.jobs.create(projectId, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 50, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockResolvedValue({ text: "hi", segments: [] })
    mockDiarizeFile.mockResolvedValue([])
    const withLease = vi.fn(passthroughWithLease)

    await makeProcessor(repos, withLease)({
      data: { jobId: job.id, type: "audio.transcription", apiKeyId },
    } as never)

    // Without the job id the digest can say "the box lost 60s to a restart" but never
    // "this job lost 60s to a restart" — the latency breakdown needs the link.
    expect(withLease).toHaveBeenCalledWith("speaches", "transcribe", expect.any(Function), undefined, job.id)
    expect(withLease).toHaveBeenCalledWith("speaches", "diarize", expect.any(Function), undefined, job.id)
  })

  it("passes the job id to the llama lease of a chat job", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    repos.modelAliases.upsert("local/agent", "backend.gguf", ["chat"], "llama")
    const job = repos.jobs.create(projectId, "chat.completion", {
      model: "local/agent", messages: [{ role: "user", content: "hi" }],
    })
    mockChatCompletions.mockResolvedValue({
      type: "json",
      data: { id: "x", object: "chat.completion", created: 1, model: "backend.gguf", choices: [] },
    })
    const withLease = vi.fn(passthroughWithLease)

    await makeProcessor(repos, withLease)({
      data: { jobId: job.id, type: "chat.completion", apiKeyId },
    } as never)

    expect(withLease).toHaveBeenCalledWith("llama", "chat", expect.any(Function), undefined, job.id)
  })

  it("passes the job id to both leases of a qwen speech job, including the reference transcription", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    const profile = repos.voiceProfiles.create({
      projectId, name: "ref", audioPath: "/data/vpc_a.wav", durationSeconds: 12, referenceText: null,
    })
    const job = repos.jobs.create(projectId, "audio.speech", {
      provider: "qwen", voice_id: profile.id, speaker_wav: profile.audioPath,
      input: "Привет", language: "ru",
    })
    mockTranscribeFile.mockResolvedValue({ text: "референс", segments: [] })
    mockQwenSynthesize.mockResolvedValue({ bytes: makeWav(1), contentType: "audio/wav" })
    const withLease = vi.fn(passthroughWithLease)

    await makeProcessor(repos, withLease)({
      data: { jobId: job.id, type: "audio.speech", apiKeyId },
    } as never)

    expect(withLease).toHaveBeenCalledWith("speaches", "transcribe", expect.any(Function), undefined, job.id)
    expect(withLease).toHaveBeenCalledWith("qwen", "speech", expect.any(Function), undefined, job.id)
  })
})

describe("worker: usage of a finished transcription", () => {
  it("records the audio it was given, in seconds, under the STT endpoint", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    const job = repos.jobs.create(projectId, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", model: "local/whisper",
    })
    // 47 minutes: the digest's "minutes of audio" is exactly this number summed up.
    mockProbeAudio.mockResolvedValue({ durationSec: 2820, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockResolvedValue({ text: "hi", segments: [] })

    await makeProcessor(repos)({
      data: { jobId: job.id, type: "audio.transcription", apiKeyId },
    } as never)

    const rows = repos.usage.list()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      projectId,
      apiKeyId,
      jobId: job.id,
      // Must match the digest's `/v1/audio/transcriptions%` filter, or the seconds
      // land in the table and still never reach the report.
      endpoint: "/v1/audio/transcriptions/async",
      model: "local/whisper",
      audioSeconds: 2820,
      statusCode: 200,
    })
  })

  it("records the audio of a transcription that failed, with the error's status code", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    const job = repos.jobs.create(projectId, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 600, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockRejectedValue(new ApiError("speaches said no", 502, "backend_bad_response"))

    await makeProcessor(repos)({
      data: { jobId: job.id, type: "audio.transcription", apiKeyId },
    } as never)

    // A failed job still burned the GPU for that audio; leaving it out makes the
    // summary look cleaner the worse things actually are.
    expect(repos.jobs.find(job.id)?.status).toBe("failed")
    expect(repos.usage.list()[0]).toMatchObject({
      endpoint: "/v1/audio/transcriptions/async",
      audioSeconds: 600,
      statusCode: 502,
    })
  })

  it("records usage for a transcription that is being retried (503 re-thrown)", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    const job = repos.jobs.create(projectId, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 30, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)
    mockTranscribeFile.mockRejectedValue(
      new ApiError("Model Manager is unavailable", 503, "backend_unavailable"),
    )

    await expect(
      makeProcessor(repos)({
        data: { jobId: job.id, type: "audio.transcription", apiKeyId },
      } as never),
    ).rejects.toThrow("Model Manager is unavailable")

    expect(repos.usage.list()[0]).toMatchObject({ statusCode: 503, audioSeconds: 30 })
  })

  // I2: whisper-client collapses an aborted fetch to the same ApiError(503,
  // "backend_unavailable") a real speaches outage produces, so without this the
  // usage row for a cancellation is indistinguishable from a real 5xx — and
  // src/monitor/db.ts's get5xxSince counts `status_code >= 500` toward a "5xx
  // spike" outage page (src/monitor/errors.ts). Six cancellations in one window
  // would otherwise page an operator for nothing. 499 is not >= 500, so it stays
  // invisible to that alert.
  it("records a cancelled attempt as 499, not the backend's 5xx, so it does not feed the outage alert", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    const job = repos.jobs.create(projectId, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    })
    mockProbeAudio.mockResolvedValue({ durationSec: 30, silencePoints: [] })
    mockExtractChunk.mockResolvedValue(undefined)

    const cancellations = createCancellationRegistry()
    // Simulates the abort landing inside whisper.transcribeFile, wrapped as a 503
    // ApiError the same way the real client wraps an in-flight AbortError.
    mockTranscribeFile.mockImplementation(async () => {
      cancellations.cancel(job.id)
      throw new ApiError("The user aborted a request.", 503, "backend_unavailable")
    })

    const processor = createWorkerProcessor({
      repos,
      modelManager: { withLease: vi.fn(passthroughWithLease), status: vi.fn() } as never,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      qwenTtsBaseUrl: "http://qwen-tts:8100",
      uploadsDir: "/tmp/ai-lab-test-uploads",
      voiceProfilesDir: "/tmp/ai-lab-test-outputs",
      cancellations,
    })

    await expect(
      processor({
        data: { jobId: job.id, type: "audio.transcription", apiKeyId }, id: "q-cancel-499", discard: vi.fn(),
      } as never),
    ).rejects.toThrow()

    expect(repos.usage.list()[0]).toMatchObject({ statusCode: 499 })
  })
})

describe("worker: usage of finished speech synthesis", () => {
  it("records generated seconds and input characters under the speech endpoint", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    const profile = repos.voiceProfiles.create({
      projectId, name: "ref", audioPath: "/data/vpc_a.wav",
      durationSeconds: 12, referenceText: "референс",
    })
    const job = repos.jobs.create(projectId, "audio.speech", {
      provider: "qwen", voice_id: profile.id, speaker_wav: profile.audioPath,
      input: "Привет, мир", language: "ru",
    })
    mockQwenSynthesize.mockResolvedValue({ bytes: makeWav(2.5), contentType: "audio/wav" })

    await makeProcessor(repos)({
      data: { jobId: job.id, type: "audio.speech", apiKeyId },
    } as never)

    const rows = repos.usage.list()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      jobId: job.id,
      endpoint: "/v1/audio/speech",
      model: "local/qwen-tts",
      inputCharacters: "Привет, мир".length,
      statusCode: 200,
    })
    expect(rows[0].audioSeconds).toBeCloseTo(2.5, 5)
  })

  it("names qwen as the model for a qwen speech job", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    const profile = repos.voiceProfiles.create({
      projectId, name: "ref", audioPath: "/data/vpc_b.wav",
      durationSeconds: 12, referenceText: "референс",
    })
    const job = repos.jobs.create(projectId, "audio.speech", {
      provider: "qwen", voice_id: profile.id, speaker_wav: profile.audioPath,
      input: "Привет", language: "ru",
    })
    mockQwenSynthesize.mockResolvedValue({ bytes: makeWav(1), contentType: "audio/wav" })

    await makeProcessor(repos)({
      data: { jobId: job.id, type: "audio.speech", apiKeyId },
    } as never)

    expect(repos.usage.list()[0]).toMatchObject({
      endpoint: "/v1/audio/speech",
      model: "local/qwen-tts",
    })
  })

  it("records a voice-cloning job's generated audio too", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    const profile = repos.voiceProfiles.create({
      projectId, name: "ref", audioPath: "/data/vpc_c.wav", durationSeconds: 12, referenceText: "x",
    })
    const job = repos.jobs.create(projectId, "voice.clone.speech", {
      voice_id: profile.id, input: "Здравствуй", language: "ru",
    })
    mockQwenSynthesize.mockResolvedValue({ bytes: makeWav(1.5), contentType: "audio/wav" })

    await makeProcessor(repos)({
      data: { jobId: job.id, type: "voice.clone.speech", apiKeyId },
    } as never)

    const rows = repos.usage.list()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      endpoint: "/v1/audio/speech",
      model: "local/qwen-tts",
      inputCharacters: "Здравствуй".length,
    })
    expect(rows[0].audioSeconds).toBeCloseTo(1.5, 5)
  })

  it("still records the request when the produced audio is not a readable wav", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    const profile = repos.voiceProfiles.create({
      projectId, name: "ref", audioPath: "/data/vpc_d.wav",
      durationSeconds: 12, referenceText: "референс",
    })
    const job = repos.jobs.create(projectId, "audio.speech", {
      provider: "qwen", voice_id: profile.id, speaker_wav: profile.audioPath,
      input: "hi", language: "ru",
    })
    // fish returns mp3, and a backend may hand back anything at all — measuring the
    // duration must never be the reason a finished synthesis is reported as failed.
    mockQwenSynthesize.mockResolvedValue({ bytes: Buffer.from("not-a-wav"), contentType: "audio/mpeg" })

    await makeProcessor(repos)({
      data: { jobId: job.id, type: "audio.speech", apiKeyId },
    } as never)

    expect(repos.jobs.find(job.id)?.status).toBe("succeeded")
    expect(repos.usage.list()[0]).toMatchObject({
      endpoint: "/v1/audio/speech",
      audioSeconds: null,
      inputCharacters: 2,
      statusCode: 200,
    })
  })

  it("records a failed synthesis with the error's status code and no generated seconds", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    const profile = repos.voiceProfiles.create({
      projectId, name: "ref", audioPath: "/data/vpc_e.wav",
      durationSeconds: 12, referenceText: "референс",
    })
    const job = repos.jobs.create(projectId, "audio.speech", {
      provider: "qwen", voice_id: profile.id, speaker_wav: profile.audioPath,
      input: "Привет", language: "ru",
    })
    mockQwenSynthesize.mockRejectedValue(new Error("qwen exploded"))

    await makeProcessor(repos)({
      data: { jobId: job.id, type: "audio.speech", apiKeyId },
    } as never)

    expect(repos.jobs.find(job.id)?.status).toBe("failed")
    expect(repos.usage.list()[0]).toMatchObject({
      endpoint: "/v1/audio/speech",
      audioSeconds: null,
      inputCharacters: "Привет".length,
      statusCode: 500,
    })
  })
})

describe("worker: usage of a finished chat completion", () => {
  it("records the tokens llama reported, under the public alias", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    repos.modelAliases.upsert("local/agent", "qwen-actual.gguf", ["chat"], "llama")
    const job = repos.jobs.create(projectId, "chat.completion", {
      model: "local/agent", messages: [{ role: "user", content: "hi" }],
    })
    mockChatCompletions.mockResolvedValue({
      type: "json",
      data: {
        id: "x", object: "chat.completion", created: 1, model: "qwen-actual.gguf", choices: [],
        usage: { prompt_tokens: 812, completion_tokens: 145, total_tokens: 957 },
      },
    })

    await makeProcessor(repos)({
      data: { jobId: job.id, type: "chat.completion", apiKeyId },
    } as never)

    expect(repos.usage.list()[0]).toMatchObject({
      endpoint: "/v1/chat/completions",
      // The digest groups tokens by model; the backend file name would split the
      // async path off from the sync one, which reports the public alias.
      model: "local/agent",
      inputTokens: 812,
      outputTokens: 145,
      statusCode: 200,
    })
  })

  it("records a chat job that failed before llama was reached", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    const job = repos.jobs.create(projectId, "chat.completion", {
      model: "no-such-alias", messages: [],
    })

    await makeProcessor(repos)({
      data: { jobId: job.id, type: "chat.completion", apiKeyId },
    } as never)

    expect(repos.jobs.find(job.id)?.status).toBe("failed")
    expect(repos.usage.list()[0]).toMatchObject({
      endpoint: "/v1/chat/completions",
      model: "no-such-alias",
      inputTokens: null,
      statusCode: 404,
    })
  })
})

describe("worker: accounting never costs a job", () => {
  it("finishes the job even when the usage row cannot be written", async () => {
    const repos = makeRepos()
    const { projectId, apiKeyId } = seedProject(repos)
    repos.modelAliases.upsert("local/agent", "backend.gguf", ["chat"], "llama")
    const job = repos.jobs.create(projectId, "chat.completion", {
      model: "local/agent", messages: [{ role: "user", content: "hi" }],
    })
    mockChatCompletions.mockResolvedValue({
      type: "json",
      data: { id: "x", object: "chat.completion", created: 1, model: "backend.gguf", choices: [] },
    })
    repos.usage.create = () => {
      throw new Error("database is locked")
    }

    await makeProcessor(repos)({
      data: { jobId: job.id, type: "chat.completion", apiKeyId },
    } as never)

    expect(repos.jobs.find(job.id)?.status).toBe("succeeded")
  })

  it("finishes the job when the queue payload predates the accounting (no api key)", async () => {
    // Messages already in Redis at deploy time carry no key. There is nothing to
    // attribute their usage to — but the work itself must still complete.
    const repos = makeRepos()
    const { projectId } = seedProject(repos)
    repos.modelAliases.upsert("local/agent", "backend.gguf", ["chat"], "llama")
    const job = repos.jobs.create(projectId, "chat.completion", {
      model: "local/agent", messages: [{ role: "user", content: "hi" }],
    })
    mockChatCompletions.mockResolvedValue({
      type: "json",
      data: { id: "x", object: "chat.completion", created: 1, model: "backend.gguf", choices: [] },
    })

    await makeProcessor(repos)({ data: { jobId: job.id, type: "chat.completion" } } as never)

    expect(repos.jobs.find(job.id)?.status).toBe("succeeded")
    expect(repos.usage.list()).toHaveLength(0)
  })
})
