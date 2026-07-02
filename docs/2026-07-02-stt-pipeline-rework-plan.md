# STT Pipeline Rework Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make long-audio transcription work on a 6 GB GPU by chunking transcription, resolving model aliases, and running diarization as a separate pass with graceful degradation.

**Architecture:** A pure `planChunks` function decides chunk boundaries from audio duration + silence points; thin ffmpeg wrappers probe and cut the file. The worker's `audio.transcription` path resolves the model alias, transcribes each chunk sequentially (offsetting timestamps), then — only if diarization is requested — unloads whisper and diarizes the whole file, degrading gracefully on failure.

**Tech Stack:** TypeScript, Node 22, Fastify, better-sqlite3, BullMQ, vitest, ffmpeg (new runtime dependency).

## Global Constraints

- Design doc: `docs/2026-07-01-stt-pipeline-rework-design.md` (source of truth).
- Fixed STT default backend model: `Systran/faster-whisper-large-v3`.
- Chunk defaults: `targetSec = 110`, `searchSec = 15`, `maxSec = 120`.
- Worker stays at `concurrency: 1` (STT jobs serialized) — do not change.
- Diarization is never chunked (speaker labels must be consistent across the whole file).
- Diarization failure must NOT fail the job — degrade to a transcript-only result.
- Test runner: `npx vitest run <file>`; type-check: `npm run lint`.
- Follow existing test style: mock backend clients via `vi.mock("../src/clients/<c>.js", …)` with module-level `vi.fn()` holders (see `tests/worker-processors.test.ts`).

---

### Task 1: `planChunks` pure function + silence-log parser

**Files:**
- Create: `src/jobs/audio-chunker.ts`
- Test: `tests/audio-chunker.test.ts`

**Interfaces:**
- Consumes: nothing (leaf module).
- Produces:
  - `interface ChunkPlan { index: number; startSec: number; endSec: number }`
  - `interface ChunkOptions { targetSec?: number; searchSec?: number; maxSec?: number }`
  - `function planChunks(durationSec: number, silencePoints: number[], opts?: ChunkOptions): ChunkPlan[]`
  - `function parseFfmpegSilence(stderr: string): number[]` — returns silence *midpoints* (seconds)

- [ ] **Step 1: Write the failing tests**

Create `tests/audio-chunker.test.ts`:

```ts
import { describe, it, expect } from "vitest";
import { planChunks, parseFfmpegSilence } from "../src/jobs/audio-chunker.js";

describe("planChunks", () => {
  it("returns a single chunk when audio is at or under the target window", () => {
    expect(planChunks(90, [])).toEqual([{ index: 0, startSec: 0, endSec: 90 }]);
  });

  it("hard-cuts at maxSec when no silence is near the boundary", () => {
    expect(planChunks(300, [])).toEqual([
      { index: 0, startSec: 0, endSec: 120 },
      { index: 1, startSec: 120, endSec: 240 },
      { index: 2, startSec: 240, endSec: 300 },
    ]);
  });

  it("cuts on the silence point nearest the target boundary", () => {
    expect(planChunks(300, [108, 205])).toEqual([
      { index: 0, startSec: 0, endSec: 108 },
      { index: 1, startSec: 108, endSec: 205 },
      { index: 2, startSec: 205, endSec: 300 },
    ]);
  });

  it("produces contiguous, non-overlapping chunks that cover the whole file", () => {
    const chunks = planChunks(500, [100, 111, 230, 340]);
    expect(chunks[0].startSec).toBe(0);
    expect(chunks[chunks.length - 1].endSec).toBe(500);
    for (let i = 1; i < chunks.length; i++) {
      expect(chunks[i].startSec).toBe(chunks[i - 1].endSec);
    }
  });
});

describe("parseFfmpegSilence", () => {
  it("extracts midpoints from silence_start/silence_end pairs", () => {
    const stderr = [
      "[silencedetect @ 0x1] silence_start: 10",
      "[silencedetect @ 0x1] silence_end: 12 | silence_duration: 2",
      "[silencedetect @ 0x1] silence_start: 100.5",
      "[silencedetect @ 0x1] silence_end: 103.5 | silence_duration: 3",
    ].join("\n");
    expect(parseFfmpegSilence(stderr)).toEqual([11, 102]);
  });

  it("ignores an unterminated trailing silence_start", () => {
    const stderr = "[silencedetect @ 0x1] silence_start: 50";
    expect(parseFfmpegSilence(stderr)).toEqual([]);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/audio-chunker.test.ts`
Expected: FAIL — cannot find module `../src/jobs/audio-chunker.js`.

- [ ] **Step 3: Implement `planChunks` + `parseFfmpegSilence`**

Create `src/jobs/audio-chunker.ts` (ffmpeg wrappers added in Task 2 — leave imports minimal for now):

```ts
export interface ChunkPlan {
  index: number;
  startSec: number;
  endSec: number;
}

export interface ChunkOptions {
  targetSec?: number;
  searchSec?: number;
  maxSec?: number;
}

/**
 * Decide transcription chunk boundaries. Pure function — no I/O.
 * Hybrid strategy: advance a window of `targetSec`; snap the cut to the silence
 * point nearest the target boundary within +/- searchSec; if none, hard-cut at
 * maxSec. Chunks are back-to-back with no overlap (cuts land on silence).
 */
export function planChunks(
  durationSec: number,
  silencePoints: number[],
  opts: ChunkOptions = {},
): ChunkPlan[] {
  const targetSec = opts.targetSec ?? 110;
  const searchSec = opts.searchSec ?? 15;
  const maxSec = opts.maxSec ?? 120;

  if (durationSec <= targetSec) {
    return [{ index: 0, startSec: 0, endSec: durationSec }];
  }

  const chunks: ChunkPlan[] = [];
  let start = 0;
  let index = 0;

  while (start < durationSec) {
    const targetEnd = start + targetSec;
    let end: number;

    if (targetEnd >= durationSec) {
      end = durationSec;
    } else {
      const candidates = silencePoints.filter(
        (p) => p > start + 1 && p >= targetEnd - searchSec && p <= targetEnd + searchSec && p < durationSec,
      );
      if (candidates.length > 0) {
        end = candidates.reduce((best, p) =>
          Math.abs(p - targetEnd) < Math.abs(best - targetEnd) ? p : best,
        );
      } else {
        end = Math.min(start + maxSec, durationSec);
      }
    }

    chunks.push({ index, startSec: start, endSec: end });
    index += 1;
    start = end;
  }

  return chunks;
}

/** Parse ffmpeg `silencedetect` stderr into silence midpoints (seconds). */
export function parseFfmpegSilence(stderr: string): number[] {
  const midpoints: number[] = [];
  let pendingStart: number | null = null;

  for (const line of stderr.split("\n")) {
    const startMatch = line.match(/silence_start:\s*([0-9.]+)/);
    if (startMatch) {
      pendingStart = Number(startMatch[1]);
      continue;
    }
    const endMatch = line.match(/silence_end:\s*([0-9.]+)/);
    if (endMatch && pendingStart !== null) {
      const end = Number(endMatch[1]);
      midpoints.push((pendingStart + end) / 2);
      pendingStart = null;
    }
  }

  return midpoints;
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/audio-chunker.test.ts`
Expected: PASS (6 tests).

- [ ] **Step 5: Commit**

```bash
git add src/jobs/audio-chunker.ts tests/audio-chunker.test.ts
git commit -m "feat(stt): add planChunks + silence-log parser for audio chunking"
```

---

### Task 2: ffmpeg wrappers `probeAudio` and `extractChunk`

**Files:**
- Modify: `src/jobs/audio-chunker.ts`
- Test: `tests/audio-chunker.test.ts` (extend)

**Interfaces:**
- Consumes: `parseFfmpegSilence` (Task 1).
- Produces:
  - `async function probeAudio(filePath: string): Promise<{ durationSec: number; silencePoints: number[] }>`
  - `async function extractChunk(filePath: string, startSec: number, endSec: number, outPath: string): Promise<void>`

These shell out to ffmpeg/ffprobe. Only the stderr-parsing glue is unit-tested (Task 1 already covers `parseFfmpegSilence`); the subprocess invocation itself is verified manually via `docker build` + a real run. Do NOT add a test that spawns ffmpeg — CI has no ffmpeg and no audio fixtures.

- [ ] **Step 1: Implement the wrappers**

Append to `src/jobs/audio-chunker.ts`:

```ts
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Probe an audio file for its duration and silence midpoints in one ffmpeg pass + one ffprobe. */
export async function probeAudio(filePath: string): Promise<{ durationSec: number; silencePoints: number[] }> {
  const { stdout } = await execFileAsync("ffprobe", [
    "-v", "error",
    "-show_entries", "format=duration",
    "-of", "default=nw=1:nk=1",
    filePath,
  ]);
  const durationSec = Number(stdout.trim());
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error(`ffprobe returned invalid duration for ${filePath}: ${stdout.trim()}`);
  }

  // silencedetect writes to stderr; a null muxer means we don't produce an output file.
  const { stderr } = await execFileAsync("ffmpeg", [
    "-i", filePath,
    "-af", "silencedetect=noise=-30dB:d=0.5",
    "-f", "null",
    "-",
  ]);

  return { durationSec, silencePoints: parseFfmpegSilence(stderr) };
}

/** Extract [startSec, endSec) from filePath into outPath (re-encoded to 16 kHz mono wav for speaches). */
export async function extractChunk(
  filePath: string,
  startSec: number,
  endSec: number,
  outPath: string,
): Promise<void> {
  await execFileAsync("ffmpeg", [
    "-y",
    "-ss", String(startSec),
    "-to", String(endSec),
    "-i", filePath,
    "-ac", "1",
    "-ar", "16000",
    "-c:a", "pcm_s16le",
    outPath,
  ]);
}
```

Note: we re-encode chunks to 16 kHz mono PCM wav rather than stream-copy. Stream-copy cannot cut cleanly at arbitrary silence boundaries (only at keyframes), which would drift the timestamps we offset by. Re-encoding a ≤120 s clip is cheap and guarantees exact boundaries.

- [ ] **Step 2: Type-check**

Run: `npm run lint`
Expected: PASS (no type errors).

- [ ] **Step 3: Run the existing chunker tests (still green)**

Run: `npx vitest run tests/audio-chunker.test.ts`
Expected: PASS (6 tests) — the pure functions are unchanged.

- [ ] **Step 4: Commit**

```bash
git add src/jobs/audio-chunker.ts
git commit -m "feat(stt): add ffmpeg probeAudio + extractChunk wrappers"
```

---

### Task 3: `WhisperClient.unloadModel`

**Files:**
- Modify: `src/clients/whisper-client.ts`
- Test: `tests/whisper-client.test.ts` (create)

**Interfaces:**
- Consumes: nothing new.
- Produces: `async unloadModel(modelId: string): Promise<void>` on `WhisperClient` — sends `DELETE /v1/models/{encoded}` and removes `modelId` from the in-memory `loadedModels` set.

- [ ] **Step 1: Write the failing test**

Create `tests/whisper-client.test.ts` (uses a real loopback HTTP server because the client calls `undiciFetch`, which the global-fetch interceptor does not catch):

```ts
import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { WhisperClient } from "../src/clients/whisper-client.js";

let server: Server | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
});

describe("WhisperClient.unloadModel", () => {
  it("sends DELETE /v1/models/{encoded} to speaches", async () => {
    const received: { method: string; url: string }[] = [];
    server = createServer((req, res) => {
      received.push({ method: req.method ?? "", url: req.url ?? "" });
      res.statusCode = 200;
      res.end("{}");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server!.address() as { port: number }).port;

    const client = new WhisperClient(`http://127.0.0.1:${port}`);
    await client.unloadModel("Systran/faster-whisper-large-v3");

    expect(received).toEqual([
      { method: "DELETE", url: "/v1/models/Systran%2Ffaster-whisper-large-v3" },
    ]);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/whisper-client.test.ts`
Expected: FAIL — `client.unloadModel is not a function`.

- [ ] **Step 3: Implement `unloadModel`**

Add this method to the `WhisperClient` class in `src/clients/whisper-client.ts` (place it right after `ensureModel`):

```ts
  /** Unload a model from speaches to free VRAM (e.g. before running diarization). */
  async unloadModel(modelId: string): Promise<void> {
    const encoded = encodeURIComponent(modelId);
    try {
      await undiciFetch(`${this.baseUrl}/v1/models/${encoded}`, {
        method: "DELETE",
        dispatcher: sttDispatcher,
      });
    } catch {
      // Best-effort: the transcript is already captured; a failed unload is non-fatal.
    }
    this.loadedModels.delete(modelId);
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/whisper-client.test.ts`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/clients/whisper-client.ts tests/whisper-client.test.ts
git commit -m "feat(stt): add WhisperClient.unloadModel to free VRAM before diarization"
```

---

### Task 4: Alias resolution — `upsert` backend param + CLI

**Files:**
- Modify: `src/db/repositories.ts:404-430` (`modelAliases.upsert`)
- Modify: `src/admin/cli.ts:11` (`validBackends`)
- Test: `tests/model-aliases.test.ts` (create), `tests/admin-cli.test.ts` (extend)

**Interfaces:**
- Consumes: `Backend` type (already exported from `repositories.ts`).
- Produces: `modelAliases.upsert(publicName: string, backendModel: string, capabilities: string[], backend?: Backend)` — `backend` defaults to `"llama"`.

- [ ] **Step 1: Write the failing repo test**

Create `tests/model-aliases.test.ts`:

```ts
import { describe, it, expect, afterEach } from "vitest";
import { createDatabase, type SqliteDatabase } from "../src/db/database.js";
import { createRepositories } from "../src/db/repositories.js";

let db: SqliteDatabase | undefined;
afterEach(() => { db?.close(); db = undefined; });

describe("modelAliases.upsert backend param", () => {
  it("defaults backend to llama for back-compat", () => {
    db = createDatabase(":memory:");
    const repos = createRepositories(db);
    repos.modelAliases.upsert("local/agent", "Qwen.gguf", ["chat"]);
    expect(repos.modelAliases.find("local/agent")).toMatchObject({ backend: "llama" });
  });

  it("stores an explicit whisper backend", () => {
    db = createDatabase(":memory:");
    const repos = createRepositories(db);
    repos.modelAliases.upsert("local/whisper", "Systran/faster-whisper-large-v3", ["stt"], "whisper");
    expect(repos.modelAliases.find("local/whisper")).toMatchObject({
      backend: "whisper",
      backendModel: "Systran/faster-whisper-large-v3",
    });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/model-aliases.test.ts`
Expected: FAIL — second test gets `backend: "llama"` (hardcoded), not `"whisper"`.

- [ ] **Step 3: Add the `backend` param to `upsert`**

In `src/db/repositories.ts`, change the `modelAliases.upsert` method signature and the value bound for the `backend` column:

```ts
      upsert(publicName: string, backendModel: string, capabilities: string[], backend: Backend = "llama") {
        db.prepare(
          `
            INSERT INTO model_aliases (
              id,
              public_name,
              backend,
              backend_model,
              capabilities_json,
              enabled,
              created_at
            ) VALUES (?, ?, ?, ?, ?, 1, ?)
            ON CONFLICT(public_name) DO UPDATE SET
              backend = excluded.backend,
              backend_model = excluded.backend_model,
              capabilities_json = excluded.capabilities_json,
              enabled = 1
          `,
        ).run(
          `mdl_${nanoid(12)}`,
          publicName,
          backend,
          backendModel,
          JSON.stringify(capabilities),
          nowIso(),
        );
      },
```

- [ ] **Step 4: Run repo test to verify it passes**

Run: `npx vitest run tests/model-aliases.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Wire the CLI to accept the backend and pass it through**

In `src/admin/cli.ts`, extend the allowed backends (line 11):

```ts
const validBackends = ["llama", "whisper", "piper"] as const;
```

Then, in the `upsert-model-alias` action, pass the parsed backend into `upsert`. Change the action body so the parsed backend is captured and forwarded:

```ts
        const backend = parseBackend(commandOptions.backend);
        const capabilities = parseCapabilities(commandOptions.capabilities);
        const alias = await options.withRepositories((repos) => {
          repos.modelAliases.upsert(publicName, backendModel, capabilities, backend);
          return repos.modelAliases.find(publicName);
        });
```

- [ ] **Step 6: Add the CLI failing test, then confirm it passes**

Append to the existing `describe("admin CLI", …)` block in `tests/admin-cli.test.ts`:

```ts
  it("upserts a whisper-backend STT alias", async () => {
    db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const outputs: unknown[] = [];

    await runAdminCommand(repos, outputs, [
      "upsert-model-alias",
      "local/whisper",
      "Systran/faster-whisper-large-v3",
      "--backend",
      "whisper",
      "--capabilities",
      "stt",
    ]);

    expect(outputs[0]).toMatchObject({
      publicName: "local/whisper",
      backend: "whisper",
      backendModel: "Systran/faster-whisper-large-v3",
      capabilities: ["stt"],
    });
  });
```

Run: `npx vitest run tests/admin-cli.test.ts`
Expected: PASS (all existing tests + the new one).

- [ ] **Step 7: Type-check + commit**

```bash
npm run lint
git add src/db/repositories.ts src/admin/cli.ts tests/model-aliases.test.ts tests/admin-cli.test.ts
git commit -m "feat(stt): support whisper/piper backends in model-alias upsert + CLI"
```

---

### Task 5: Rework the worker `audio.transcription` path

**Files:**
- Modify: `src/jobs/worker.ts:49-78` (the `audio.transcription` case) + imports
- Test: `tests/worker-processors.test.ts` (extend)

**Interfaces:**
- Consumes: `planChunks`, `probeAudio`, `extractChunk` (Tasks 1-2); `WhisperClient.unloadModel` (Task 3); `repos.modelAliases.find` (existing).
- Produces: result object `{ text: string; segments?: AnnotatedSegment[]; diarization_skipped?: true; diarization_error?: string }`.

- [ ] **Step 1: Write the failing tests**

At the TOP of `tests/worker-processors.test.ts`, add whisper + chunker mocks alongside the existing `vi.mock` blocks (keep the existing llama/xtts mocks as they are):

```ts
const mockEnsureModel = vi.fn();
const mockTranscribeFile = vi.fn();
const mockUnloadModel = vi.fn();
const mockDiarizeFile = vi.fn();
vi.mock("../src/clients/whisper-client.js", () => ({
  WhisperClient: vi.fn().mockImplementation(() => ({
    ensureModel: mockEnsureModel,
    transcribeFile: mockTranscribeFile,
    unloadModel: mockUnloadModel,
    diarizeFile: mockDiarizeFile,
  })),
}));

const mockProbeAudio = vi.fn();
const mockExtractChunk = vi.fn();
vi.mock("../src/jobs/audio-chunker.js", async (importActual) => {
  const actual = await importActual<typeof import("../src/jobs/audio-chunker.js")>();
  return { ...actual, probeAudio: mockProbeAudio, extractChunk: mockExtractChunk };
});
```

Then add a new describe block at the end of the file:

```ts
describe("worker processor: audio.transcription", () => {
  function makeProcessor(repos: ReturnType<typeof makeRepos>) {
    return createWorkerProcessor({
      repos,
      modelManager: { activate: vi.fn().mockResolvedValue(undefined), status: vi.fn() } as any,
      llamaBaseUrl: "http://llama:8081",
      whisperBaseUrl: "http://speaches:8000",
      xttsBaseUrl: "http://xtts:8082",
      fishSpeechBaseUrl: "http://fish-speech:8080",
      voiceProfilesDir: "/tmp/ai-lab-test-outputs",
    });
  }

  it("resolves the model alias and transcribes a single short chunk", async () => {
    const repos = makeRepos();
    const project = repos.projects.create("test");
    repos.modelAliases.upsert("local/whisper", "Systran/faster-whisper-large-v3", ["stt"], "whisper");
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", model: "local/whisper",
    });

    mockProbeAudio.mockResolvedValue({ durationSec: 90, silencePoints: [] });
    mockExtractChunk.mockResolvedValue(undefined);
    mockTranscribeFile.mockResolvedValue({ text: "hello world", segments: [{ start: 0, end: 2, text: "hello world" }] });

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q1" } as any);

    expect(mockEnsureModel).toHaveBeenCalledWith("Systran/faster-whisper-large-v3");
    expect(mockTranscribeFile).toHaveBeenCalledTimes(1);
    const result = repos.jobs.find(job.id)?.result as { text: string };
    expect(result.text).toBe("hello world");
  });

  it("defaults to large-v3 when no alias matches", async () => {
    const repos = makeRepos();
    const project = repos.projects.create("test");
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    });
    mockProbeAudio.mockResolvedValue({ durationSec: 90, silencePoints: [] });
    mockExtractChunk.mockResolvedValue(undefined);
    mockTranscribeFile.mockResolvedValue({ text: "x", segments: [] });

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q2" } as any);

    expect(mockEnsureModel).toHaveBeenCalledWith("Systran/faster-whisper-large-v3");
  });

  it("concatenates text and offsets segment timestamps across chunks", async () => {
    const repos = makeRepos();
    const project = repos.projects.create("test");
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a",
    });
    mockProbeAudio.mockResolvedValue({ durationSec: 300, silencePoints: [] }); // -> [0,120],[120,240],[240,300]
    mockExtractChunk.mockResolvedValue(undefined);
    mockTranscribeFile
      .mockResolvedValueOnce({ text: "one", segments: [{ start: 0, end: 5, text: "one" }] })
      .mockResolvedValueOnce({ text: "two", segments: [{ start: 0, end: 5, text: "two" }] })
      .mockResolvedValueOnce({ text: "three", segments: [{ start: 0, end: 5, text: "three" }] });

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q3" } as any);

    expect(mockTranscribeFile).toHaveBeenCalledTimes(3);
    const result = repos.jobs.find(job.id)?.result as { text: string };
    expect(result.text).toBe("one two three");
    expect(repos.jobs.find(job.id)?.status).toBe("succeeded");
  });

  it("unloads whisper before diarizing and merges speakers", async () => {
    const repos = makeRepos();
    const project = repos.projects.create("test");
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    });
    const callOrder: string[] = [];
    mockProbeAudio.mockResolvedValue({ durationSec: 90, silencePoints: [] });
    mockExtractChunk.mockResolvedValue(undefined);
    mockTranscribeFile.mockImplementation(async () => {
      callOrder.push("transcribe");
      return { text: "hi", segments: [{ start: 0, end: 4, text: "hi" }] };
    });
    mockUnloadModel.mockImplementation(async () => { callOrder.push("unload"); });
    mockDiarizeFile.mockImplementation(async () => {
      callOrder.push("diarize");
      return [{ start: 0, end: 4, speaker: "SPEAKER_00" }];
    });

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q4" } as any);

    expect(callOrder).toEqual(["transcribe", "unload", "diarize"]);
    const result = repos.jobs.find(job.id)?.result as { segments: { speaker: string | null }[] };
    expect(result.segments[0].speaker).toBe("SPEAKER_00");
  });

  it("degrades gracefully when diarization fails", async () => {
    const repos = makeRepos();
    const project = repos.projects.create("test");
    const job = repos.jobs.create(project.id, "audio.transcription", {
      filePath: "/tmp/nope.m4a", filename: "a.m4a", diarize: true,
    });
    mockProbeAudio.mockResolvedValue({ durationSec: 90, silencePoints: [] });
    mockExtractChunk.mockResolvedValue(undefined);
    mockTranscribeFile.mockResolvedValue({ text: "hi", segments: [{ start: 0, end: 4, text: "hi" }] });
    mockUnloadModel.mockResolvedValue(undefined);
    mockDiarizeFile.mockRejectedValue(new Error("CUDA out of memory"));

    await makeProcessor(repos)({ data: { jobId: job.id, type: "audio.transcription" }, id: "q5" } as any);

    const dbJob = repos.jobs.find(job.id);
    expect(dbJob?.status).toBe("succeeded");
    const result = dbJob?.result as { text: string; diarization_skipped?: boolean; diarization_error?: string };
    expect(result.text).toBe("hi");
    expect(result.diarization_skipped).toBe(true);
    expect(result.diarization_error).toContain("out of memory");
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/worker-processors.test.ts`
Expected: FAIL — new tests fail (worker still uses the old single-pass path; `unloadModel`/`probeAudio` not called, `text` concatenation absent).

- [ ] **Step 3: Rework the `audio.transcription` case**

In `src/jobs/worker.ts`, add imports at the top:

```ts
import { planChunks, probeAudio, extractChunk } from "./audio-chunker.js"
```

Replace the entire `case "audio.transcription": { … }` block (lines 49-78) with:

```ts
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
              const chunkPath = `${req.filePath}.chunk${chunk.index}${ext}`
              chunkPaths.push(chunkPath)
              await extractChunk(req.filePath, chunk.startSec, chunk.endSec, chunkPath)
              const part = await whisper.transcribeFile(
                chunkPath,
                `audio${ext}`,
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

            // #3 diarization runs as a SEPARATE pass after whisper is unloaded (VRAM freed),
            // over the whole file (speaker labels must be consistent). Degrade gracefully.
            if (req.diarize) {
              await whisper.unloadModel(backendModel)
              try {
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
          } finally {
            // Always remove temp chunks (regenerated on every attempt); leave the source in place
            // on a thrown 503 so BullMQ can retry it.
            await Promise.all(chunkPaths.map((p) => fs.unlink(p).catch(() => {})))
          }
          break
        }
```

Also add `TranscriptSegment` to the diarization type import at the top of the file (line 16):

```ts
import { mergeTranscriptWithDiarization, type AnnotatedSegment, type TranscriptSegment } from "./diarization.js"
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/worker-processors.test.ts`
Expected: PASS (existing chat/speech tests + 5 new transcription tests).

- [ ] **Step 5: Full test suite + type-check**

Run: `npx vitest run && npm run lint`
Expected: PASS. In particular the existing `tests/audio.test.ts` (sync route, unchanged) and `tests/jobs.test.ts` still pass.

- [ ] **Step 6: Commit**

```bash
git add src/jobs/worker.ts tests/worker-processors.test.ts
git commit -m "feat(stt): chunk transcription, resolve aliases, sequential diarization with graceful degradation"
```

---

### Task 6: Add ffmpeg to the runtime Docker image

**Files:**
- Modify: `Dockerfile` (runtime stage, before `USER node`)

**Interfaces:**
- Consumes/Produces: none (infra).

- [ ] **Step 1: Add the ffmpeg install layer**

In `Dockerfile`, in the `runtime` stage (`FROM node:22-bookworm-slim AS runtime`), add an install step BEFORE the `USER node` line (line 21):

```dockerfile
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
```

- [ ] **Step 2: Verify ffmpeg is present in the built image**

Run:
```bash
docker build -t ai-lab-gateway:ffmpeg-check .
docker run --rm --entrypoint sh ai-lab-gateway:ffmpeg-check -c "ffmpeg -version && ffprobe -version"
```
Expected: both print version banners (no "not found").

- [ ] **Step 3: Commit**

```bash
git add Dockerfile
git commit -m "build: install ffmpeg in runtime image for STT chunking"
```

---

## Self-Review

**Spec coverage:**
- #1 alias resolution → Task 4 (upsert + CLI) + Task 5 Step 3 (worker resolves via `find`, default large-v3). ✓
- #2 chunking → Task 1 (`planChunks`), Task 2 (`probeAudio`/`extractChunk`), Task 5 (chunk loop + offset). ✓
- #3 sequential diarization + graceful degradation → Task 3 (`unloadModel`), Task 5 (unload→diarize order, try/catch, `diarization_skipped`). ✓
- #4 concurrency/cleanup → Task 5 (`finally` chunk cleanup; `concurrency: 1` untouched per Global Constraints). ✓
- Dockerfile ffmpeg → Task 6. ✓
- Testing strategy (pure planner, mocked backends, degradation) → Tasks 1, 5. ✓
- Result shape (`diarization_skipped`/`diarization_error`) → Task 5 Step 3, matches spec. ✓
- Out of scope (#5 speaches TTL, #6 docs) → intentionally omitted. ✓

**Type consistency:** `ChunkPlan`/`ChunkOptions`/`planChunks` signatures match between Task 1 and Task 5 usage. `unloadModel(modelId)` name matches Task 3 ↔ Task 5. `upsert(..., backend?)` matches Task 4 ↔ Task 5 (worker uses `find`, not `upsert`, so no coupling risk). Result object property names (`diarization_skipped`, `diarization_error`) identical in worker impl and tests.

**Placeholder scan:** No TBD/TODO; every code step shows full code; every run step gives an expected result.
