import { ApiError } from "../errors.js";

export interface LlamaChatResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: unknown[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  };
}

export type LlamaChatResult =
  | { type: "json"; data: LlamaChatResponse }
  | { type: "stream"; body: ReadableStream<Uint8Array>; contentType: string };

export class LlamaClient {
  constructor(private readonly baseUrl: string) {}

  async chatCompletions(payload: Record<string, unknown>): Promise<LlamaChatResult> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      });
    } catch {
      throw new ApiError("llama.cpp is unavailable", 503, "backend_unavailable");
    }

    if (!response.ok) {
      throw new ApiError(
        `llama.cpp returned HTTP ${response.status}`,
        response.status >= 500 ? 503 : 502,
        "backend_unavailable",
      );
    }

    if (payload.stream === true) {
      if (!response.body) {
        throw new ApiError("llama.cpp returned an empty stream", 502, "backend_bad_response");
      }

      return {
        type: "stream",
        body: response.body,
        contentType: response.headers.get("content-type") ?? "text/event-stream",
      };
    }

    try {
      return { type: "json", data: (await response.json()) as LlamaChatResponse };
    } catch {
      throw new ApiError("llama.cpp returned invalid JSON", 502, "backend_bad_response");
    }
  }
}
