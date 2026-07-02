# Diarization VRAM Reset — Design

Date: 2026-07-02
Status: Approved (evidence-forced), implementing
Scope: `src/model-manager/`, `src/clients/model-manager-client.ts`, `src/jobs/worker.ts`

## Problem

The STT rework (2026-07-02) runs diarization as a separate pass after
`whisper.unloadModel()` (`DELETE /v1/models/{id}` on speaches). Empirically on the
production box (GTX 1660, 6 GB), this **does not work**: diarization always returns
HTTP 500 and degrades to text-only (no speaker labels), on both a 30-min file and a
3-min clip.

Root cause, measured directly on the server:

| Step | VRAM used |
|---|---|
| large-v3 resident | 2288 MiB |
| `DELETE /v1/models/large-v3` → HTTP 200 | **still 2288 MiB** |
| diarization attempt | spikes to 5462 → HTTP 500 (OOM) |
| **restart speaches container** (fresh process) | **1 MiB** |
| diarization on the clean GPU | HTTP 200 → real `SPEAKER_00`/`SPEAKER_01` |

`DELETE` unloads the model from speaches' registry but the CUDA caching allocator
does **not** return the VRAM. Only a **process restart** reclaims it. Diarization
needs ~3 GB and fits comfortably on a clean 6 GB GPU — it just cannot coexist with
the held whisper allocation.

## Goal

Make transcription + diarization work sequentially on one 6 GB GPU by genuinely
reclaiming VRAM between the two passes — i.e. restart speaches instead of `DELETE`.

## Non-Goals

- Concurrent transcription + diarization (won't fit 6 GB — that's the whole point).
- Moving diarization to CPU (a valid alternative, but a speaches-config change; this
  design keeps diarization on GPU and just gives it a clean one).
- Changing the non-diarized transcription path (works; untouched).

## Design

### 1. model-manager — `POST /restart`

Add an endpoint that force-restarts a backend's container to reclaim VRAM. It
reuses the existing serialized `activationChain` (so it never races an `/activate`)
and the existing `docker.stopContainer`/`startContainer`/`pollHealthz`.

Semantics: **make `backend` the sole, freshly-started active backend.**
- exclusive profile: if a *different* backend is active, stop it; then
  stop+start the target (fresh process = clean VRAM), poll healthz, set
  `activeBackend = backend`.
- concurrent profile: no-op `{ ok: true }` (VRAM isn't exclusive there), mirroring
  `/activate`.

On healthz timeout: best-effort stop, throw `HttpError(408)` (same as `/activate`).

### 2. `ModelManagerClient.restart(backend)`

```ts
async restart(backend: Backend): Promise<void>
```
`POST {baseUrl}/restart` with `{ backend }`; same error handling as `activate()`
(throws `"Model Manager is unavailable"` on network error, surfaces `body.error`
on non-2xx).

### 3. Worker `audio.transcription` diarize path

Replace the ineffective `whisper.unloadModel(backendModel)` with
`modelManager.restart("speaches")`:

```
6. transcribe all chunks (whisper resident)      // unchanged
7. if req.diarize:
     try {
       await modelManager.restart("speaches")     // reclaim VRAM (DELETE can't)
       diarizationSegments = whisper.diarizeFile(whole file)   // clean GPU → works
       result.segments = merge(transcriptSegments, diarizationSegments)
     } catch {
       result.diarization_skipped = true; result.diarization_error = <msg>
     }
```

- Transcript text/segments are already in worker memory before the restart, so
  restarting speaches does not lose them.
- Graceful degradation is unchanged: any failure (restart or diarize) → transcript
  returned with `diarization_skipped: true`.
- `whisper.unloadModel` is no longer called by the worker (left on the client as a
  still-valid, tested capability; removing it is out of scope).

Order note: transcribe-first, then restart, then diarize. The restart happens only
when `diarize` is requested — the common (no-diarize) path is untouched and pays no
restart cost.

## Trade-offs

- A speaches restart is ~25–30 s and briefly interrupts STT/TTS. Acceptable for an
  async diarization job, and consistent with how model-manager already restarts
  containers on backend switches.
- After a diarize job, whisper is unloaded (fresh speaches); the next transcription
  job reloads large-v3 (~30 s). Inherent to sequential single-GPU use.

## Testing

- `ModelManagerClient.restart` — client posts to `/restart` with the backend;
  network error → `"Model Manager is unavailable"`; non-2xx surfaces `body.error`.
- Worker diarize path — `modelManager.restart` is called with `"speaches"` before
  `diarizeFile`; on success, segments merged; on `restart` throw OR `diarizeFile`
  throw, job still `succeeded` with `diarization_skipped: true`.
- model-manager `/restart` endpoint logic is thin glue over docker-control; covered
  by the client test + manual server verification (a real diarize job returning
  speaker labels).

## Deploy

Rebuild and recreate **model-manager, gateway, worker** (model-manager for the new
endpoint; gateway/worker for the client + worker change). Verify end-to-end: a
`diarize=true` job returns real `SPEAKER_*` segments.
