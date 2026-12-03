import { Agent, fetch as undiciFetch, type Response as UndiciResponse } from "undici"
import { ApiError } from "../errors.js"

export interface QwenTtsSynthesizeRequest {
  text: string
  referenceAudioPath: string
  referenceText: string
  language: string
}

export interface QwenTtsSynthesizeResponse {
  bytes: Buffer
  contentType: string
}

// We use undici's own fetch (not Node's global fetch) for the same reason WhisperClient does:
// a dispatcher built from the standalone `undici` package cannot be handed to Node's *built-in*
// undici fetch ("invalid onRequestStart method" — different undici instances).
//
// qwen-tts holds the connection open with no response headers until the whole generation is
// done (src/qwen-tts-server/main.py returns the wav in one shot), exactly like speaches STT.
// undici defaults to a 300s headersTimeout, and on 2026-08-09 it fired mid-generation and
// surfaced as a false "Qwen TTS backend is unavailable" — a retryable 503, so BullMQ ran the
// job twice more. Each retry took a fresh GPU lease, restarted the container, and started
// another generation on top of the abandoned one, which the server never cancels. The bot sat
// on "генерирую" for ~15 minutes and the job never reached a terminal state.
// Disable the per-stage timeouts and rely on the absolute abort backstop below instead.
const ttsDispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 })

// Measured at 0.52-0.56x realtime on the box, and audioSpeechSchema allows 5000
// characters — roughly 6 minutes of speech, so up to ~12 minutes of compute.
// The retired XttsClient had no timeout at all; here a hung request would pin the GPU lease
// until the lease TTL sweeps it, so the ceiling is explicit.
const REQUEST_TIMEOUT_MS = 15 * 60 * 1000

/**
 * Decide how a failed request to the qwen backend is reported upstream.
 *
 * `worker.ts` re-throws 503s for BullMQ to retry (attempts: 3) and treats anything else as
 * terminal, so this function decides whether a failure costs one GPU lease or three.
 *
 * The error shapes that actually arrive here:
 *   - the AbortSignal.timeout() backstop fired  →  err.name === "TimeoutError"
 *   - an undici per-stage timeout fired         →  err is a TypeError whose
 *                                                  err.cause.code is "UND_ERR_HEADERS_TIMEOUT"
 *                                                  or "UND_ERR_BODY_TIMEOUT"
 *                                                  (err.name is "TypeError", NOT "TimeoutError")
 *   - connection refused, DNS failure, socket reset  →  anything else
 *
 * The line drawn here: "the backend answered too slowly" is terminal, because a retry costs
 * another full REQUEST_TIMEOUT_MS and stacks a second generation onto a GPU the first one has
 * not released. "We never reached the backend" stays retryable — model-manager restarts qwen
 * when a lease is acquired (~28s of cold load), and a connection refused inside that window is
 * exactly the transient case BullMQ's retry exists for.
 */
export function classifyRequestFailure(err: unknown): ApiError {
  const causeCode = (err as { cause?: { code?: unknown } } | null)?.cause?.code

  // The absolute backstop fired: the generation genuinely ran past the ceiling.
  if (err instanceof Error && err.name === "TimeoutError") {
    return new ApiError(
      `Qwen TTS did not finish within ${REQUEST_TIMEOUT_MS / 60000} minutes`,
      504,
      "backend_timeout",
    )
  }

  // A per-stage undici timeout. Disabled on ttsDispatcher, so reaching this means someone
  // re-enabled one — still a slow backend, not a missing one, so keep it terminal.
  if (causeCode === "UND_ERR_HEADERS_TIMEOUT" || causeCode === "UND_ERR_BODY_TIMEOUT") {
    return new ApiError("Qwen TTS stopped responding mid-request", 504, "backend_timeout")
  }

  return new ApiError("Qwen TTS backend is unavailable", 503, "backend_unavailable")
}

export class QwenTtsClient {
  constructor(private readonly baseUrl: string) {}

  async synthesize(req: QwenTtsSynthesizeRequest): Promise<QwenTtsSynthesizeResponse> {
    let response: UndiciResponse
    try {
      response = await undiciFetch(`${this.baseUrl}/v1/tts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: req.text,
          reference_audio_path: req.referenceAudioPath,
          reference_text: req.referenceText,
          language: req.language,
        }),
        dispatcher: ttsDispatcher,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (err) {
      throw classifyRequestFailure(err)
    }

    // A 400 is the wrapper rejecting the request itself (unsupported language,
    // missing reference file). That is the caller's fault, not a dead backend —
    // reporting it as backend_unavailable would make the worker retry it forever.
    if (response.status === 400) {
      throw new ApiError(await response.text(), 400, "invalid_request")
    }
    if (!response.ok) {
      throw new ApiError(
        `Qwen TTS backend returned HTTP ${response.status}`,
        response.status >= 500 ? 503 : 502,
        "backend_unavailable",
      )
    }

    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? "audio/wav",
    }
  }
}
