import { describe, it, expect, afterEach } from "vitest"
import { createServer, type Server } from "node:http"
import { QwenTtsClient, classifyRequestFailure } from "../src/clients/qwen-tts-client.js"
import { ApiError } from "../src/errors.js"

// QwenTtsClient calls undici's fetch, not globalThis.fetch, so stubbing globalThis.fetch no
// longer intercepts anything — these tests drive a real loopback server, like whisper-client's.
let server: Server | undefined

afterEach(() => {
  server?.close()
  server = undefined
})

async function listen(handler: Parameters<typeof createServer>[1]): Promise<string> {
  server = createServer(handler)
  await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve))
  return `http://127.0.0.1:${(server!.address() as { port: number }).port}`
}

const REQ = {
  text: "Привет",
  referenceAudioPath: "/app/data/voice-profiles/vpc_abc.wav",
  referenceText: "Это референс",
  language: "ru",
}

describe("QwenTtsClient.synthesize", () => {
  it("posts the reference path and text, and returns the wav bytes", async () => {
    let seenUrl = ""
    let seenBody: unknown = null
    const base = await listen((req, res) => {
      seenUrl = req.url ?? ""
      const chunks: Buffer[] = []
      req.on("data", (c) => chunks.push(Buffer.from(c)))
      req.on("end", () => {
        seenBody = JSON.parse(Buffer.concat(chunks).toString("utf8"))
        res.writeHead(200, { "content-type": "audio/wav" })
        res.end(Buffer.from("RIFFfake"))
      })
    })

    const result = await new QwenTtsClient(base).synthesize(REQ)

    expect(seenUrl).toBe("/v1/tts")
    expect(seenBody).toEqual({
      text: "Привет",
      reference_audio_path: "/app/data/voice-profiles/vpc_abc.wav",
      reference_text: "Это референс",
      language: "ru",
    })
    expect(result.bytes.toString()).toBe("RIFFfake")
    expect(result.contentType).toBe("audio/wav")
  })

  it("maps an unreachable backend to 503 backend_unavailable", async () => {
    // Bind a port, then release it, so the address is routable but nothing is listening.
    const base = await listen(() => {})
    await new Promise<void>((resolve) => server!.close(() => resolve()))
    server = undefined

    await expect(new QwenTtsClient(base).synthesize(REQ)).rejects.toMatchObject({
      statusCode: 503,
      code: "backend_unavailable",
    })
  })

  it("surfaces a 400 from the backend as invalid_request, not a backend failure", async () => {
    const base = await listen((_req, res) => {
      res.writeHead(400, { "content-type": "application/json" })
      res.end(JSON.stringify({ detail: "Unsupported language 'xx'" }))
    })

    const err = await new QwenTtsClient(base).synthesize({ ...REQ, language: "xx" }).catch((e: unknown) => e)

    expect(err).toBeInstanceOf(ApiError)
    expect((err as ApiError).statusCode).toBe(400)
    expect((err as ApiError).code).toBe("invalid_request")
  })

  it("maps a backend 5xx to 503 so the worker retries it", async () => {
    const base = await listen((_req, res) => {
      res.writeHead(500)
      res.end("boom")
    })

    await expect(new QwenTtsClient(base).synthesize(REQ)).rejects.toMatchObject({ statusCode: 503 })
  })
})

describe("classifyRequestFailure", () => {
  it("maps an AbortSignal.timeout TimeoutError to 504 backend_timeout, not 503 (so the worker does not retry a 15-minute request)", () => {
    // What AbortSignal.timeout() produces when it fires: a DOMException (or Error, per the
    // polyfill) named "TimeoutError" — indistinguishable from a plain connection failure
    // unless the classifier checks err.name specifically.
    const err = new Error("The operation was aborted due to timeout")
    err.name = "TimeoutError"

    const api = classifyRequestFailure(err)

    expect(api).toBeInstanceOf(ApiError)
    expect(api.statusCode).toBe(504)
    expect(api.code).toBe("backend_timeout")
  })

  it("maps an undici stage timeout to 504 backend_timeout, not a retryable 503", () => {
    // Regression for the 2026-08-09 outage. undici's 300s headersTimeout fired mid-generation
    // and rejected with a TypeError — err.name is "TypeError", so an `err.name === "TimeoutError"`
    // check misses it entirely and the live backend gets reported as unavailable. Because 503 is
    // retryable, BullMQ ran the job twice more, each retry piling another generation onto the GPU.
    const cause = new Error("Headers Timeout Error")
    cause.name = "HeadersTimeoutError"
    ;(cause as Error & { code: string }).code = "UND_ERR_HEADERS_TIMEOUT"
    const err = new TypeError("fetch failed", { cause })

    const api = classifyRequestFailure(err)

    expect(api).toBeInstanceOf(ApiError)
    expect(api.statusCode).toBe(504)
    expect(api.code).toBe("backend_timeout")
  })

  it("maps an undici body timeout to 504 backend_timeout too", () => {
    const cause = new Error("Body Timeout Error")
    cause.name = "BodyTimeoutError"
    ;(cause as Error & { code: string }).code = "UND_ERR_BODY_TIMEOUT"

    const api = classifyRequestFailure(new TypeError("fetch failed", { cause }))

    expect(api.statusCode).toBe(504)
    expect(api.code).toBe("backend_timeout")
  })

  it("still maps a genuine connection failure to a retryable 503", () => {
    const cause = new Error("connect ECONNREFUSED 172.20.0.5:8100")
    ;(cause as Error & { code: string }).code = "ECONNREFUSED"

    const api = classifyRequestFailure(new TypeError("fetch failed", { cause }))

    expect(api.statusCode).toBe(503)
    expect(api.code).toBe("backend_unavailable")
  })
})
