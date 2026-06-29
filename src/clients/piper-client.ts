import { ApiError } from "../errors.js";

export interface SpeechRequest {
  model: string;
  voice: string;
  input: string;
  response_format?: string;
}

export interface SpeechResponse {
  bytes: Buffer;
  contentType: string;
}

export class PiperClient {
  constructor(private readonly baseUrl: string) {}

  async synthesize(payload: SpeechRequest): Promise<SpeechResponse> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/v1/audio/speech`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch {
      throw new ApiError("TTS backend is unavailable", 503, "backend_unavailable");
    }

    if (!response.ok) {
      throw new ApiError(
        `TTS backend returned HTTP ${response.status}`,
        response.status >= 500 ? 503 : 502,
        "backend_unavailable",
      );
    }

    return {
      bytes: Buffer.from(await response.arrayBuffer()),
      contentType: response.headers.get("content-type") ?? "audio/wav",
    };
  }
}
