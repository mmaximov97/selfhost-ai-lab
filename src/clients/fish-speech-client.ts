import fs from "node:fs/promises"
import { pack } from "msgpackr"
import { ApiError } from "../errors.js"

export interface FishSpeechSynthesizeRequest {
  text: string
  referenceAudioPath: string
  referenceText?: string
}

export interface FishSpeechSynthesizeResponse {
  bytes: Buffer
  contentType: string
}

export class FishSpeechClient {
  constructor(private readonly baseUrl: string) {}

  async synthesize(req: FishSpeechSynthesizeRequest): Promise<FishSpeechSynthesizeResponse> {
    const audio = await fs.readFile(req.referenceAudioPath)

    const packed: Buffer = pack({
      text: req.text,
      references: [{ audio, text: req.referenceText ?? "" }],
      format: "wav",
      streaming: false,
    })
    // Copy into a plain ArrayBuffer so TypeScript's DOM types accept it as BodyInit
    const body = packed.buffer.slice(packed.byteOffset, packed.byteOffset + packed.byteLength) as ArrayBuffer

    let response: Response
    try {
      response = await fetch(`${this.baseUrl}/v1/tts`, {
        method: "POST",
        headers: { "Content-Type": "application/msgpack" },
        body,
      })
    } catch {
      throw new ApiError("Fish Speech backend is unavailable", 503, "backend_unavailable")
    }

    if (!response.ok) {
      throw new ApiError(
        `Fish Speech backend returned HTTP ${response.status}`,
        response.status >= 500 ? 502 : response.status,
        "backend_unavailable",
      )
    }

    return { bytes: Buffer.from(await response.arrayBuffer()), contentType: "audio/wav" }
  }
}
