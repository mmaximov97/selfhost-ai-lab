import { describe, it, expect, vi } from "vitest"
import { FishSpeechClient } from "../src/clients/fish-speech-client.js"

vi.mock("node:fs/promises", () => ({
  default: { readFile: vi.fn().mockResolvedValue(Buffer.from("fake-wav")) },
}))

describe("FishSpeechClient", () => {
  it("sends msgpack request and returns audio bytes", async () => {
    const fakeAudio = Buffer.from("RIFF")
    global.fetch = vi.fn().mockResolvedValue({
      ok: true,
      arrayBuffer: async () => fakeAudio.buffer,
    } as unknown as Response)

    const client = new FishSpeechClient("http://localhost:8085")
    const result = await client.synthesize({
      text: "Привет",
      referenceAudioPath: "/fake/path.wav",
      referenceText: "Тестовый текст",
    })

    expect(result.bytes).toBeInstanceOf(Buffer)
    expect(result.contentType).toBe("audio/wav")
    const [url, init] = (global.fetch as ReturnType<typeof vi.fn>).mock.calls[0] as [string, RequestInit]
    expect(url).toBe("http://localhost:8085/v1/tts")
    expect((init.headers as Record<string, string>)["Content-Type"]).toBe("application/msgpack")
  })

  it("throws 503 on network error", async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error("ECONNREFUSED"))
    const client = new FishSpeechClient("http://localhost:8085")
    await expect(
      client.synthesize({ text: "hi", referenceAudioPath: "/fake/path.wav" })
    ).rejects.toMatchObject({ statusCode: 503 })
  })

  it("throws ApiError on non-ok response", async () => {
    global.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
    } as Response)
    const client = new FishSpeechClient("http://localhost:8085")
    await expect(
      client.synthesize({ text: "hi", referenceAudioPath: "/fake/path.wav" })
    ).rejects.toMatchObject({ statusCode: 502 })
  })
})
