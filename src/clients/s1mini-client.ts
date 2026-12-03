import { ApiError } from "../errors.js";

const SYSTEM_PROMPT =
  "You are a text normalizer for speech-to-text transcripts. The input begins with a control line specifying the styling, structure, and context settings; clean the transcript to match those settings and output only the cleaned text.";
const CONTROL_LINE = "[Styling: semi-casual] [Structure: prose] [Context: general]";

interface S1MiniChatResponse {
  choices?: Array<{ message?: { content?: unknown } }>;
}

export class S1MiniClient {
  constructor(private readonly baseUrl: string) {}

  async clean(rawText: string): Promise<string> {
    let response: Response;
    try {
      response = await fetch(`${this.baseUrl}/v1/chat/completions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          model: "s1-mini",
          temperature: 0,
          max_tokens: 512,
          messages: [
            { role: "system", content: SYSTEM_PROMPT },
            { role: "user", content: `${CONTROL_LINE}\n${rawText}` },
          ],
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new ApiError("s1-mini is unavailable", 503, "backend_unavailable");
    }

    if (!response.ok) {
      throw new ApiError(
        `s1-mini returned HTTP ${response.status}`,
        response.status >= 500 ? 503 : 502,
        "backend_unavailable",
      );
    }

    let data: S1MiniChatResponse;
    try {
      data = (await response.json()) as S1MiniChatResponse;
    } catch {
      throw new ApiError("s1-mini returned invalid JSON", 502, "backend_bad_response");
    }

    const content = data.choices?.[0]?.message?.content;
    if (typeof content !== "string" || content.trim().length === 0) {
      throw new ApiError("s1-mini response did not include text", 502, "backend_bad_response");
    }

    return content;
  }
}
