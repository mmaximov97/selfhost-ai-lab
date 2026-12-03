import fs from "node:fs"
import { Readable } from "node:stream"
import { Agent, fetch as undiciFetch, type Response as UndiciResponse } from "undici"
import { ApiError } from "../errors.js";
import type { DiarizationSegment, TranscriptSegment, TranscriptWord } from "../jobs/diarization.js";

// We use undici's own fetch (not Node's global fetch) throughout this client: passing a dispatcher
// built from the standalone `undici` package to Node's *built-in* undici fetch throws
// "invalid onRequestStart method" because they are different undici instances. undici.fetch + the
// undici Agent are version-matched.
//
// speaches does not stream transcription responses — it holds the connection open with no response
// headers until the entire file is transcribed. undici defaults to a 300s headersTimeout, which
// fired mid-transcription on long audio and surfaced as a false "STT backend is unavailable",
// triggering BullMQ retries that spawned duplicate concurrent transcriptions competing for the GPU.
// Disable the per-stage timeouts for STT calls and rely on an absolute abort backstop instead.
const sttDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 })
// undici's RequestInit accepts ReadableStream/FormData bodies, but TS sees the global
// ReadableStream/FormData as distinct types, so we cast the options through `unknown`.
type UndiciRequestInit = NonNullable<Parameters<typeof undiciFetch>[1]>
// Absolute cap for a single STT request. At ~5x realtime on a GTX 1660, even multi-hour audio stays
// well under this; a request still pending after 2h is treated as a genuinely hung backend.
const STT_REQUEST_TIMEOUT_MS = 2 * 60 * 60 * 1000

export class WhisperClient {
  private readonly loadedModels = new Set<string>()

  constructor(private readonly baseUrl: string) {}

  private async isModelLoaded(modelId: string): Promise<boolean> {
    try {
      const res = await undiciFetch(`${this.baseUrl}/v1/models`)
      if (!res.ok) return false
      const data = (await res.json()) as { data?: Array<{ id: string }> }
      return (data.data ?? []).some((m) => m.id === modelId)
    } catch {
      return false
    }
  }

  async ensureModel(modelId: string, timeoutMs = 900_000): Promise<void> {
    // In-memory cache: skip HTTP round-trip if we already loaded this model in this process
    if (this.loadedModels.has(modelId)) return

    // Skip the POST if model is already loaded in speaches — avoids concurrent-load deadlock
    if (await this.isModelLoaded(modelId)) {
      this.loadedModels.add(modelId)
      return
    }

    const encoded = encodeURIComponent(modelId)
    let response: UndiciResponse;
    // speaches' POST /v1/models is blocking: it holds the connection open until the model is
    // fully downloaded from HuggingFace and loaded into GPU memory. Give it enough time.
    const signal = AbortSignal.timeout(timeoutMs)
    try {
      response = await undiciFetch(`${this.baseUrl}/v1/models/${encoded}`, {
        method: "POST",
        signal,
        dispatcher: sttDispatcher,
      })
    } catch (err) {
      if (err instanceof Error && err.name === "TimeoutError") {
        throw new ApiError("STT backend model load timed out", 503, "backend_unavailable")
      }
      throw new ApiError("STT backend is unavailable", 503, "backend_unavailable")
    }
    // 200 = loaded, 409 = already loaded — both are fine
    if (!response.ok && response.status !== 409) {
      throw new ApiError(`STT backend failed to load model: HTTP ${response.status}`, 503, "backend_unavailable")
    }
    this.loadedModels.add(modelId)
  }

  /** Unload a model from speaches to free VRAM (e.g. before running diarization). */
  async unloadModel(modelId: string): Promise<void> {
    const encoded = encodeURIComponent(modelId)
    try {
      await undiciFetch(`${this.baseUrl}/v1/models/${encoded}`, {
        method: "DELETE",
        dispatcher: sttDispatcher,
      })
    } catch {
      // Best-effort: the transcript is already captured; a failed unload is non-fatal.
    }
    this.loadedModels.delete(modelId)
  }

  async transcribeFile(
    filePath: string,
    filename: string,
    model: string,
    language?: string,
    // VAD (voice activity detection) strips silence before transcription. Without it, faster-whisper
    // hallucinates on long silent stretches (e.g. screen-share onboarding where someone clicks
    // around without speaking), spiralling into repeated phrases like "Вот. Вот. Вот." that can fill
    // 90%+ of a transcript. Default on.
    vadFilter: boolean = true,
    /**
     * Cancellation from the job registry. Combined with the absolute timeout
     * rather than replacing it: a cancelled job must stop, and a hung backend
     * must still stop on its own.
     */
    signal?: AbortSignal,
  ): Promise<{ text: string; segments: TranscriptSegment[] }> {
    // Stream file directly to speaches instead of loading into memory
    const boundary = `----FormBoundary${Date.now().toString(36)}`
    const disposition = `Content-Disposition: form-data; name="file"; filename="${filename}"`
    const fileStream = fs.createReadStream(filePath)
    const webStream = Readable.toWeb(fileStream) as ReadableStream<Uint8Array>

    const encoder = new TextEncoder()
    const parts: (Uint8Array | ReadableStream<Uint8Array>)[] = [
      encoder.encode(`--${boundary}\r\n${disposition}\r\nContent-Type: application/octet-stream\r\n\r\n`),
      webStream,
      encoder.encode(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="model"\r\n\r\n${model}`),
      // verbose_json makes speaches return per-segment timestamps. speaches' default ("json")
      // returns text only, leaving `segments` empty — which silently breaks diarization merge
      // (no transcript segments to attach speaker labels to) and any timecoded output.
      encoder.encode(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="response_format"\r\n\r\nverbose_json`),
      // Word timestamps let diarization give each word its own speaker and cut a segment where the
      // speaker changes; per segment, a second voice inside ~30 s went to whoever talked longest.
      // Asking for "word" alone would drop segment timestamps, so both are listed.
      encoder.encode(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="timestamp_granularities[]"\r\n\r\nword`),
      encoder.encode(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="timestamp_granularities[]"\r\n\r\nsegment`),
      ...(language ? [encoder.encode(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="language"\r\n\r\n${language}`)] : []),
      ...(vadFilter ? [encoder.encode(`\r\n--${boundary}\r\nContent-Disposition: form-data; name="vad_filter"\r\n\r\ntrue`)] : []),
      encoder.encode(`\r\n--${boundary}--\r\n`),
    ]

    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const part of parts) {
          if (part instanceof Uint8Array) {
            controller.enqueue(part)
          } else {
            const reader = part.getReader()
            while (true) {
              const { done, value } = await reader.read()
              if (done) break
              controller.enqueue(value)
            }
          }
        }
        controller.close()
      },
    })

    let response: UndiciResponse;
    try {
      response = await undiciFetch(`${this.baseUrl}/v1/audio/transcriptions`, {
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body,
        duplex: "half",
        signal: signal
          ? AbortSignal.any([AbortSignal.timeout(STT_REQUEST_TIMEOUT_MS), signal])
          : AbortSignal.timeout(STT_REQUEST_TIMEOUT_MS),
        dispatcher: sttDispatcher,
      } as unknown as UndiciRequestInit)
    } catch {
      throw new ApiError("STT backend is unavailable", 503, "backend_unavailable")
    }
    return this.parseTranscriptionResponse(response)
  }

  /**
   * Is speaches still serving? Used to read a 5xx correctly — see parseTranscriptionResponse.
   * Deliberately separate from isModelLoaded, which answers "false" for an unreachable backend
   * too and so cannot distinguish the two cases.
   */
  private async isBackendAlive(): Promise<boolean> {
    try {
      const res = await undiciFetch(`${this.baseUrl}/v1/models`, { dispatcher: sttDispatcher })
      await res.body?.cancel()
      return res.ok
    } catch {
      return false
    }
  }

  private async parseTranscriptionResponse(response: UndiciResponse): Promise<{ text: string; segments: TranscriptSegment[] }> {
    if (!response.ok) {
      // speaches 0.9.0-rc.3 answers 500 both when it has fallen over and when the audio simply
      // holds no detectable speech (music-only or silent): faster-whisper raises
      // RuntimeError("No clip timestamps found") and the router does not catch it. The body is a
      // bare "Internal Server Error" with nothing to match on, and it happens with vad_filter
      // either way — verified 2026-08-03 — so the only discriminator left is backend liveness.
      // Getting this wrong is expensive: "backend_unavailable" is a 503, which makes BullMQ retry
      // audio that can never succeed, and points whoever reads the error at the server instead of
      // the file.
      if (response.status >= 500 && (await this.isBackendAlive())) {
        throw new ApiError(
          "STT backend could not transcribe this audio — most likely it contains no detectable speech (music-only or silent recording). The backend itself is up.",
          422,
          "no_speech_detected",
        );
      }
      throw new ApiError(
        `STT backend returned HTTP ${response.status}`,
        response.status >= 500 ? 503 : 502,
        "backend_unavailable",
      );
    }

    let data: { text?: unknown; segments?: unknown[]; words?: unknown[] | null };
    try {
      data = (await response.json()) as { text?: unknown; segments?: unknown[]; words?: unknown[] | null };
    } catch {
      throw new ApiError("STT backend returned invalid JSON", 502, "backend_bad_response");
    }

    if (typeof data.text !== "string") {
      throw new ApiError("STT backend response did not include text", 502, "backend_bad_response");
    }

    const segments: TranscriptSegment[] = Array.isArray(data.segments)
      ? data.segments.map((s: unknown) => {
          const seg = s as { start: number; end: number; text: string };
          return { start: Number(seg.start), end: Number(seg.end), text: String(seg.text) };
        })
      : [];
    if (Array.isArray(data.words) && data.words.length) attachWords(segments, data.words);

    // The patched speaches image (speaches/patch.py) answers 200 with an empty transcription when
    // VAD finds no speech, where stock 0.9.0-rc.3 answered 500. Report it the same way either way.
    if (data.text.trim() === "" && segments.length === 0) {
      throw new ApiError(
        "STT backend found no speech in this audio (music-only or silent recording).",
        422,
        "no_speech_detected",
      );
    }

    return { text: data.text, segments };
  }

  private async parseDiarizationResponse(response: UndiciResponse): Promise<DiarizationSegment[]> {
    if (!response.ok) {
      throw new ApiError(
        `STT backend returned HTTP ${response.status}`,
        response.status >= 500 ? 503 : 502,
        "backend_unavailable",
      );
    }

    let data: { segments?: unknown[] };
    try {
      data = (await response.json()) as { segments?: unknown[] };
    } catch {
      throw new ApiError("STT backend returned invalid JSON", 502, "backend_bad_response");
    }

    if (!Array.isArray(data.segments)) return [];
    return data.segments.map((s: unknown) => {
      const seg = s as { start: number; end: number; speaker: string };
      return { start: Number(seg.start), end: Number(seg.end), speaker: String(seg.speaker) };
    });
  }

  async transcribe(form: FormData): Promise<{ text: string; segments: TranscriptSegment[] }> {
    // This path receives a global FormData (built by the sync route from the incoming multipart
    // request) and must use Node's global fetch — passing a global FormData to the standalone
    // undici.fetch fails the same way a foreign dispatcher does. It serves short inline clips, which
    // don't hit the long-transcription timeout that the worker's transcribeFile path does.
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/v1/audio/transcriptions`, {
        method: "POST",
        body: form,
      });
    } catch {
      throw new ApiError("STT backend is unavailable", 503, "backend_unavailable");
    }
    return this.parseTranscriptionResponse(response as unknown as UndiciResponse);
  }

  async diarize(form: FormData): Promise<DiarizationSegment[]> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/v1/audio/diarization`, {
        method: "POST",
        body: form,
      });
    } catch {
      throw new ApiError("STT backend is unavailable", 503, "backend_unavailable");
    }
    return this.parseDiarizationResponse(response as unknown as UndiciResponse);
  }

  async diarizeFile(
    filePath: string,
    filename: string,
    /**
     * Cancellation from the job registry. Combined with the absolute timeout
     * rather than replacing it: a cancelled job must stop, and a hung backend
     * must still stop on its own.
     */
    signal?: AbortSignal,
  ): Promise<DiarizationSegment[]> {
    const boundary = `----FormBoundary${Date.now().toString(36)}`;
    const disposition = `Content-Disposition: form-data; name="file"; filename="${filename}"`;
    const fileStream = fs.createReadStream(filePath);
    const webStream = Readable.toWeb(fileStream) as ReadableStream<Uint8Array>;

    const encoder = new TextEncoder();
    const parts: (Uint8Array | ReadableStream<Uint8Array>)[] = [
      encoder.encode(`--${boundary}\r\n${disposition}\r\nContent-Type: application/octet-stream\r\n\r\n`),
      webStream,
      encoder.encode(`\r\n--${boundary}--\r\n`),
    ];

    const body = new ReadableStream<Uint8Array>({
      async start(controller) {
        for (const part of parts) {
          if (part instanceof Uint8Array) {
            controller.enqueue(part);
          } else {
            const reader = part.getReader();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              controller.enqueue(value);
            }
          }
        }
        controller.close();
      },
    });

    let response: UndiciResponse;
    try {
      response = await undiciFetch(`${this.baseUrl}/v1/audio/diarization`, {
        method: "POST",
        headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` },
        body,
        duplex: "half",
        signal: signal
          ? AbortSignal.any([AbortSignal.timeout(STT_REQUEST_TIMEOUT_MS), signal])
          : AbortSignal.timeout(STT_REQUEST_TIMEOUT_MS),
        dispatcher: sttDispatcher,
      } as unknown as UndiciRequestInit);
    } catch {
      throw new ApiError("STT backend is unavailable", 503, "backend_unavailable");
    }
    return this.parseDiarizationResponse(response);
  }
}

/**
 * speaches returns verbose_json words as one flat top-level list (it flattens faster-whisper's
 * per-segment words). Put each back into its segment: both lists are in time order, so a word
 * belongs to the first segment whose end is past the word's midpoint (or the last segment).
 */
function attachWords(segments: TranscriptSegment[], rawWords: unknown[]): void {
  if (!segments.length) return
  let i = 0
  for (const raw of rawWords) {
    const w = raw as { start: number; end: number; word: string }
    const word: TranscriptWord = { start: Number(w.start), end: Number(w.end), word: String(w.word) }
    const mid = (word.start + word.end) / 2
    while (i < segments.length - 1 && mid > segments[i].end) i++
    ;(segments[i].words ??= []).push(word)
  }
}
