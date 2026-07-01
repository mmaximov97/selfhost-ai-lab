# STT Pipeline Rework — Design

Date: 2026-07-01
Status: Approved (design), pending implementation plan
Scope: `src/jobs/worker.ts` `audio.transcription` path + supporting modules

## Problem

On the production server (10.0.0.3, GTX 1660, 6 GB VRAM) long-audio transcription
fails. Diagnostics identified three coupled defects in the worker's
`audio.transcription` path:

1. **Model aliases don't resolve (#1).** `worker.ts` passes `req.model`
   (e.g. `local/whisper`) straight into `whisper.ensureModel()`. speaches only
   knows the backend id (`Systran/faster-whisper-large-v3`), so the load 404s and
   the job fails with `STT backend failed to load model: HTTP 404`.

2. **Single-pass transcription OOMs on long audio (#2).** `transcribeFile` streams
   the entire file to speaches in one request. On a Turing GPU with broken FP16 we
   run `WHISPER__COMPUTE_TYPE=int8_float32`; CTranslate2 reserves one activation
   buffer sized to the whole audio length, so past a threshold the single
   allocation no longer fits and CUDA OOMs even on an otherwise-idle GPU.
   Measured single-request ceilings: `large-v3` OK ≤120 s / OOM ≥180 s;
   `medium` OK up to 300 s.

3. **Diarization runs concurrently with transcription (#3).** After transcribing,
   the worker diarizes the same file while whisper is still resident (TTL 3600).
   whisper + ONNX diarization (segmentation + wespeaker) together exceed 6 GB → OOM.
   Run separately (whisper unloaded first), diarization of a 5-min clip succeeds
   at ~5734/6144 MB peak.

Secondary: retry storms (#4) are already mitigated (worker `concurrency: 1`
serializes STT jobs; the `headersTimeout: 0` fix in `whisper-client.ts` removed the
false-timeout retries). speaches TTL/resident-model tuning (#5) and docs/skill
updates (#6) are **out of scope** for this design and tracked as follow-ups.

## Goals

- Transcribe 40+ min audio without OOM on 6 GB.
- Resolve public model aliases (`local/whisper` → backend id) with a safe default.
- Run diarization as a separate pass after whisper is unloaded; degrade gracefully
  if diarization itself OOMs, so the user always gets the transcript.

## Non-Goals

- speaches-side config (TTL, resident-model limits) — #5.
- Docs / skill / compose-run ergonomics — #6.
- Chunking the diarization pass. Speaker labels (`SPEAKER_00/01`) must be
  consistent across the whole recording, so diarization stays a single whole-file
  pass. Only transcription is chunked.

## Design

### Overview

The core move is to split **chunk planning** (a pure function, no I/O) from
**chunk execution** (ffmpeg + HTTP side effects). Planning is
`(durationSec, silencePoints) → chunk boundaries` and is unit-testable without
ffmpeg or a GPU. Everything that touches ffmpeg or speaches is a thin wrapper
around that plan. Bounding each request to a ≤120 s window is what actually fixes
the OOM: the per-request activation buffer can no longer grow with total length.

Reworked `audio.transcription` flow:

```
1. modelManager.activate("speaches")
2. backendModel = resolveAlias(req.model)              // #1
3. whisper.ensureModel(backendModel)
4. { durationSec, silencePoints } = probeAudio(file)
5. chunks = planChunks(durationSec, silencePoints)     // #2
6. for chunk of chunks (sequential; worker concurrency=1):
     extractChunk(file, chunk) -> tmp
     seg = whisper.transcribeFile(tmp) with timestamps offset by chunk.startSec
     accumulate text + segments; unlink tmp
7. if req.diarize:                                     // #3
     whisper.unloadModel(backendModel)                 // free VRAM
     try   { diarizeFile(whole file); merge with transcript }
     catch { result.diarization_skipped = true; result.diarization_error = msg }
8. cleanup: unlink source + any remaining tmp chunks (finally)
```

### Component 1 — `src/jobs/audio-chunker.ts`

Two layers, deliberately separated so the logic is testable without side effects.

**`planChunks(durationSec, silencePoints, opts?)` — pure function.**
Returns `Array<{ index: number; startSec: number; endSec: number }>`.

- Options with defaults: `targetSec = 110`, `searchSec = 15`, `maxSec = 120`.
- Hybrid strategy: advance a window of `targetSec` from the current start; move the
  cut point to the nearest silence point within `±searchSec` of the target
  boundary; if no silence is in range, hard-cut at `min(start + maxSec, duration)`.
- Chunks are back-to-back with **no overlap** (cuts land on silence, so words
  aren't split → no dedup needed).
- If `durationSec ≤ targetSec`, return a single chunk `[0, durationSec]` — short
  clips keep today's behavior.

`silencePoints` is a list of silence *midpoints* (seconds) derived from ffmpeg
`silencedetect` start/end pairs. Planner treats them as candidate cut points.

**`probeAudio(filePath)` — ffmpeg wrapper.**
One pass: duration via `ffprobe`, silence via `ffmpeg -af silencedetect`.
Returns `{ durationSec, silencePoints }`. Parses `silence_start`/`silence_end`
from ffmpeg stderr; the cut candidate is the midpoint of each detected silence.

**`extractChunk(filePath, startSec, endSec, outPath)` — ffmpeg wrapper.**
Extracts `[startSec, endSec)` to `outPath`. Prefer stream copy (`-ss -to -c copy`);
fall back to wav re-encode when copy can't cut cleanly at the boundary.

The two ffmpeg wrappers sit behind a small interface so the worker can be tested
with them mocked; only these functions shell out.

### Component 2 — `WhisperClient.unloadModel(modelId)`

`DELETE /v1/models/{encodeURIComponent(modelId)}` against speaches (returns 200),
and remove `modelId` from the in-memory `loadedModels` set so a later `ensureModel`
re-loads it. Used to free VRAM before diarization. Non-2xx responses are logged but
not fatal to the transcription result (the transcript is already captured).

### Component 3 — Alias resolution (#1)

- `repos.modelAliases.upsert(publicName, backendModel, capabilities, backend)` —
  add a `backend` parameter (default `"llama"` for back-compat) instead of the
  hardcoded `"llama"` at `repositories.ts:425`.
- Admin CLI: `validBackends = ["llama", "whisper", "piper"]` so `--backend whisper`
  is accepted; `parseBackend` updated accordingly.
- Worker resolves via the existing repo:
  `const backendModel = repos.modelAliases.find(req.model)?.backendModel
   ?? "Systran/faster-whisper-large-v3"`.
  This mirrors the chat path (`chat-routes.ts:147`) — one resolution mechanism
  across the gateway, and it stays correct on a fresh install where no STT alias
  has been seeded.
- `large-v3` is the fixed STT default. Client model choice still flows through
  alias resolution, but with ≤120 s chunks there is no length-driven reason to
  fall back to `medium`.

### Component 4 — Diarization sequencing + graceful degradation (#3)

Diarization runs only after `unloadModel`. Wrap the diarize+merge in try/catch;
on **any** failure (not just OOM) set `diarization_skipped: true` and
`diarization_error: <message>` on the result and still mark the job `succeeded`.
The transcript is returned regardless of diarization outcome.

Result shape:

```ts
{
  text: string,
  segments?: AnnotatedSegment[],      // present when diarization succeeded
  diarization_skipped?: true,          // present when diarization was requested but failed
  diarization_error?: string,
}
```

### Component 5 — Concurrency / cleanup (#4)

No new serialization needed — worker `concurrency: 1` already serializes STT jobs.
Add an explicit invariant comment and move temp-chunk cleanup into a `finally` so a
job that dies mid-chunking leaves no orphaned files in `uploadsDir`.

### Component 6 — Dockerfile

Add `apt-get install -y --no-install-recommends ffmpeg` to the runtime stage,
before `USER node`, then clean apt lists. The worker runs on the same gateway
image, so this covers both.

## Error Handling

- **ffprobe/silencedetect failure:** fail the job with a clear message
  (`audio probe failed`); no partial transcription.
- **A chunk's transcription fails:** propagate — the whole job fails and BullMQ
  retries (serialized). Temp chunks cleaned in `finally`.
- **Diarization failure:** graceful degradation (above); job succeeds.
- **`unloadModel` non-2xx:** logged, non-fatal.

## Testing

- **`planChunks` unit tests** (no ffmpeg): short file → single chunk; long file
  with silence near boundaries → cuts land on silence; long file with no silence in
  range → hard cut at `maxSec`; verify contiguous, non-overlapping, full coverage;
  verify per-chunk timestamp offset math.
- **Worker flow tests** via `fake-backends.ts`: fake speaches returns per-chunk
  segments; assert text concatenation and that segment timestamps are offset by
  `chunk.startSec`. `probeAudio`/`extractChunk` are mocked at their interface.
- **Alias resolution tests**: `find` hit → backend id used; miss → default
  `large-v3`; CLI accepts `--backend whisper`.
- **Diarization degradation test**: fake diarize throws → result has
  `diarization_skipped: true` and job is `succeeded`.

## Open Risks

- **Whole-file diarization may not fit 6 GB on very long recordings.** A final
  server measurement (42-min file, single diarization pass) was still pending at
  design time. Graceful degradation covers this for now: if it OOMs, the user gets
  the transcript without speakers. If the measurement later shows a hard length
  ceiling, add a length-based skip threshold as a follow-up.

## Follow-ups (out of scope)

- #5 speaches `WHISPER__TTL` / resident-model limits (speaches-side config).
- #6 docs + `ailab-new-project` skill note on `compose exec` vs `compose run`;
  document that model-manager does not manage VRAM inside speaches.
