import { ApiError } from "../errors.js";

export interface SynthesizeRequest {
  text: string;
  speakerWavPath: string;
  language: string;
}

export interface SynthesizeResponse {
  bytes: Buffer;
  contentType: string;
}

export interface XttsSettings {
  stream_chunk_size: number;
  temperature: number;
  speed: number;
  length_penalty: number;
  repetition_penalty: number;
  top_p: number;
  top_k: number;
  enable_text_splitting: boolean;
}

// Mirrors xtts-api-server defaults, verified 2026-06-22 against a live
// daswer123/xtts-api-server GET /get_tts_settings. Because the worker always
// posts a full merged settings object before every synthesis (the no-leak
// invariant), these MUST match the server defaults — otherwise a request that
// omits a tuning param would silently shift the backend away from its own
// default. stream_chunk_size is not returned by GET (streaming-only, irrelevant
// to /tts_to_audio); 100 is the server default.
export const DEFAULT_XTTS_SETTINGS: XttsSettings = {
  stream_chunk_size: 100,
  temperature: 0.75,
  speed: 1.0,
  length_penalty: 1.0,
  repetition_penalty: 5.0,
  top_p: 0.85,
  top_k: 50,
  enable_text_splitting: true,
};

export class XttsClient {
  constructor(private readonly baseUrl: string) {}

  async synthesize(payload: SynthesizeRequest): Promise<SynthesizeResponse> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/tts_to_audio`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          text: payload.text,
          speaker_wav: payload.speakerWavPath,
          language: payload.language,
        }),
      });
    } catch {
      throw new ApiError("XTTS backend is unavailable", 503, "backend_unavailable");
    }

    if (!response.ok) {
      throw new ApiError(
        `XTTS backend returned HTTP ${response.status}`,
        response.status >= 500 ? 503 : 502,
        "backend_unavailable",
      );
    }

    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? "audio/wav",
    };
  }

  async setSettings(settings: XttsSettings): Promise<void> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/set_tts_settings`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(settings),
      });
    } catch {
      throw new ApiError("XTTS backend is unavailable", 503, "backend_unavailable");
    }

    if (!response.ok) {
      throw new ApiError(
        `XTTS backend returned HTTP ${response.status}`,
        response.status >= 500 ? 503 : 502,
        "backend_unavailable",
      );
    }
  }
}
