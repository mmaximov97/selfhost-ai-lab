import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer, type Server } from "node:http";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WhisperClient } from "../src/clients/whisper-client.js";

let server: Server | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
  // Global here on purpose: a mid-test failure in the spy-heavy test below (the one
  // that mocks AbortSignal.timeout/any) must not leak those spies into later tests in
  // this file — restoreMocks is not set in vitest.config.ts, so nothing else does this.
  vi.restoreAllMocks();
});

describe("WhisperClient.transcribeFile", () => {
  it("requests verbose_json and parses the returned segments", async () => {
    let receivedBody = "";
    let receivedUrl = "";
    server = createServer((req, res) => {
      receivedUrl = req.url ?? "";
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        receivedBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "hello world", segments: [{ start: 0, end: 2.5, text: "hello world" }] }));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server!.address() as { port: number }).port;

    const audioPath = join(tmpdir(), `wc-test-${Date.now()}.wav`);
    writeFileSync(audioPath, Buffer.from("RIFFfakewav"));

    const client = new WhisperClient(`http://127.0.0.1:${port}`);
    const result = await client.transcribeFile(audioPath, "audio.wav", "Systran/faster-whisper-large-v3", "ru");

    expect(receivedUrl).toBe("/v1/audio/transcriptions");
    // must ask speaches for segments, or diarization has nothing to label
    expect(receivedBody).toContain('name="response_format"');
    expect(receivedBody).toContain("verbose_json");
    expect(result.text).toBe("hello world");
    expect(result.segments).toEqual([{ start: 0, end: 2.5, text: "hello world" }]);
  });
});

describe("WhisperClient.transcribeFile word timestamps", () => {
  it("asks for word timestamps and nests speaches' flat words list into their segments", async () => {
    let receivedBody = "";
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(Buffer.from(c)));
      req.on("end", () => {
        receivedBody = Buffer.concat(chunks).toString("utf8");
        res.writeHead(200, { "content-type": "application/json" });
        // speaches puts words at the top level of verbose_json, not inside segments
        res.end(JSON.stringify({
          text: "a b c",
          segments: [{ start: 0, end: 2, text: " a b" }, { start: 2, end: 4, text: " c" }],
          words: [
            { start: 0, end: 1, word: " a" },
            { start: 1, end: 2, word: " b" },
            { start: 2.5, end: 3.5, word: " c" },
          ],
        }));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server!.address() as { port: number }).port;
    const audioPath = join(tmpdir(), `wc-words-${Date.now()}.wav`);
    writeFileSync(audioPath, Buffer.from("RIFFfakewav"));

    const result = await new WhisperClient(`http://127.0.0.1:${port}`).transcribeFile(audioPath, "audio.wav", "m");

    expect(receivedBody).toMatch(/name="timestamp_granularities\[\]"\r\n\r\nword/);
    expect(receivedBody).toMatch(/name="timestamp_granularities\[\]"\r\n\r\nsegment/);
    expect(result.segments).toEqual([
      { start: 0, end: 2, text: " a b", words: [{ start: 0, end: 1, word: " a" }, { start: 1, end: 2, word: " b" }] },
      { start: 2, end: 4, text: " c", words: [{ start: 2.5, end: 3.5, word: " c" }] },
    ]);
  });
});

describe("WhisperClient.transcribeFile when speaches finds no speech", () => {
  // The patched speaches image (speaches/patch.py) answers 200 with an empty transcription when
  // VAD finds no speech, instead of a 500. The client must keep reporting no_speech_detected:
  // the worker counts those to skip silent chunks and to fail an all-silent file explicitly.
  it("maps an empty 200 transcription to no_speech_detected", async () => {
    server = createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "", segments: [], language: "ru", duration: 56.3 }));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server!.address() as { port: number }).port;
    const audioPath = join(tmpdir(), `wc-empty-${Date.now()}.wav`);
    writeFileSync(audioPath, Buffer.from("RIFFfakewav"));

    await expect(
      new WhisperClient(`http://127.0.0.1:${port}`).transcribeFile(
        audioPath, "audio.wav", "Systran/faster-whisper-large-v3", "ru",
      ),
    ).rejects.toMatchObject({ statusCode: 422, code: "no_speech_detected" });
  });
});

describe("WhisperClient.transcribeFile when speaches returns 500", () => {
  // speaches 0.9.0-rc.3 crashes with an unhandled RuntimeError ("No clip timestamps found") when
  // the audio holds no detectable speech — music-only or silent recordings. It answers HTTP 500
  // with a bare "Internal Server Error" body, and does so whether vad_filter is true or false, so
  // the cause can only be told apart from a real outage by checking whether the backend is alive.
  const startServer = async (modelsAlive: boolean) => {
    server = createServer((req, res) => {
      if ((req.url ?? "").startsWith("/v1/models")) {
        if (!modelsAlive) {
          res.destroy();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "Systran/faster-whisper-large-v3" }] }));
        return;
      }
      req.resume();
      req.on("end", () => {
        res.writeHead(500, { "content-type": "text/plain" });
        res.end("Internal Server Error");
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server!.address() as { port: number }).port;
    const audioPath = join(tmpdir(), `wc-nospeech-${Date.now()}.wav`);
    writeFileSync(audioPath, Buffer.from("RIFFfakewav"));
    return { client: new WhisperClient(`http://127.0.0.1:${port}`), audioPath };
  };

  it("reports unusable audio, not an outage, when the backend is still alive", async () => {
    const { client, audioPath } = await startServer(true);

    await expect(
      client.transcribeFile(audioPath, "audio.wav", "Systran/faster-whisper-large-v3", "ru"),
    ).rejects.toMatchObject({
      statusCode: 422,
      code: "no_speech_detected",
    });
  });

  it("still reports a retryable outage when the backend is unreachable", async () => {
    const { client, audioPath } = await startServer(false);

    await expect(
      client.transcribeFile(audioPath, "audio.wav", "Systran/faster-whisper-large-v3", "ru"),
    ).rejects.toMatchObject({
      statusCode: 503,
      code: "backend_unavailable",
    });
  });
});

describe("WhisperClient.unloadModel", () => {
  it("sends DELETE /v1/models/{encoded} to speaches", async () => {
    const received: { method: string; url: string }[] = [];
    server = createServer((req, res) => {
      received.push({ method: req.method ?? "", url: req.url ?? "" });
      res.statusCode = 200;
      res.end("{}");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server!.address() as { port: number }).port;

    const client = new WhisperClient(`http://127.0.0.1:${port}`);
    await client.unloadModel("Systran/faster-whisper-large-v3");

    expect(received).toEqual([
      { method: "DELETE", url: "/v1/models/Systran%2Ffaster-whisper-large-v3" },
    ]);
  });
});

// Task 3's job-cancellation signal, verified against a real in-flight request rather
// than a mocked WhisperClient (tests/worker-processors.test.ts mocks WhisperClient
// entirely, so it cannot observe what the signal argument actually does to the fetch).
describe("WhisperClient cancellation signal", () => {
  it("aborts transcribeFile when the caller's signal fires mid-request, instead of hanging until the 2h backstop", async () => {
    server = createServer((req) => {
      // Accept the connection but never respond -- speaches holds the connection open
      // with no headers until the whole file is transcribed, so this mirrors a real
      // in-flight transcription that the caller wants to cancel.
      req.resume();
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server!.address() as { port: number }).port;

    const audioPath = join(tmpdir(), `wc-abort-transcribe-${Date.now()}.wav`);
    writeFileSync(audioPath, Buffer.from("RIFFfakewav"));

    const controller = new AbortController();
    const client = new WhisperClient(`http://127.0.0.1:${port}`);
    const call = client.transcribeFile(
      audioPath, "audio.wav", "Systran/faster-whisper-large-v3", "ru", true, controller.signal,
    );

    // Give the request a moment to actually reach the server before aborting, so this
    // exercises a genuine in-flight abort rather than an abort-before-send race.
    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();

    // whisper-client's catch block collapses every fetch failure (including an abort)
    // to the same 503 -- the observable proof here is that the call terminates instead
    // of hanging, not the specific error shape.
    await expect(call).rejects.toMatchObject({ statusCode: 503, code: "backend_unavailable" });
  });

  it("aborts diarizeFile when the caller's signal fires mid-request, instead of hanging until the 2h backstop", async () => {
    server = createServer((req) => {
      req.resume();
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server!.address() as { port: number }).port;

    const audioPath = join(tmpdir(), `wc-abort-diarize-${Date.now()}.wav`);
    writeFileSync(audioPath, Buffer.from("RIFFfakewav"));

    const controller = new AbortController();
    const client = new WhisperClient(`http://127.0.0.1:${port}`);
    const call = client.diarizeFile(audioPath, "audio.wav", controller.signal);

    await new Promise((resolve) => setTimeout(resolve, 20));
    controller.abort();

    await expect(call).rejects.toMatchObject({ statusCode: 503, code: "backend_unavailable" });
  });

  // Regression guard for a future "simplification" that swaps the combinator for the
  // caller's signal alone: that would compile, pass the two abort tests above, and still
  // quietly leave a hung backend (one that never calls back and whose caller never
  // cancels) running forever, since nothing would ever fire the absolute timeout.
  //
  // What this proves: passing a signal does not change which timeout duration
  // transcribeFile/diarizeFile ask AbortSignal.timeout() for, and the resulting timeout
  // signal is still handed to AbortSignal.any() alongside the caller's signal (2 elements,
  // not 1) rather than being dropped in favor of the caller's signal alone.
  // What this does NOT prove: that the timeout signal actually fires after the real ~2h
  // duration elapses, or that undici honors it correctly once it does -- both would
  // require either waiting out the real timeout or making STT_REQUEST_TIMEOUT_MS
  // injectable, neither of which this fix round changes. The unsignalled request path
  // (AbortSignal.timeout alone, no combinator) already exercises that the timeout value
  // itself works via speaches' real HTTP timeout behavior in production; this test only
  // pins that supplying a cancellation signal does not remove it from the request.
  it("keeps the absolute request timeout in the combination when a cancellation signal is also passed", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");
    const anySpy = vi.spyOn(AbortSignal, "any");

    const respondOk: Parameters<typeof createServer>[1] = (req, res) => {
      req.resume();
      req.on("end", () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ text: "ok", segments: [] }));
      });
    };
    server = createServer(respondOk);
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server!.address() as { port: number }).port;
    const client = new WhisperClient(`http://127.0.0.1:${port}`);
    const audioPath = join(tmpdir(), `wc-combine-${Date.now()}.wav`);
    writeFileSync(audioPath, Buffer.from("RIFFfakewav"));

    // Baseline: no external signal -- the absolute timeout is used directly.
    await client.transcribeFile(audioPath, "audio.wav", "Systran/faster-whisper-large-v3", "ru");
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    const baselineTimeoutMs = timeoutSpy.mock.calls[0]?.[0];
    expect(anySpy).not.toHaveBeenCalled();

    // With an external signal -- must still ask for the identical timeout duration, and
    // combine it (not swap it out) via AbortSignal.any.
    const controller = new AbortController();
    await client.transcribeFile(
      audioPath, "audio.wav", "Systran/faster-whisper-large-v3", "ru", true, controller.signal,
    );

    expect(timeoutSpy).toHaveBeenCalledTimes(2);
    expect(timeoutSpy.mock.calls[1]?.[0]).toBe(baselineTimeoutMs);
    expect(anySpy).toHaveBeenCalledTimes(1);
    const combined = anySpy.mock.calls[0]?.[0] as AbortSignal[];
    expect(combined).toHaveLength(2);
    expect(combined).toContain(controller.signal);

    // Same pin for diarizeFile's identical `signal ? AbortSignal.any([...]) : ...` expression.
    timeoutSpy.mockClear();
    anySpy.mockClear();
    await client.diarizeFile(audioPath, "audio.wav");
    expect(timeoutSpy).toHaveBeenCalledTimes(1);
    const diarizeBaselineMs = timeoutSpy.mock.calls[0]?.[0];
    expect(anySpy).not.toHaveBeenCalled();

    const diarizeController = new AbortController();
    await client.diarizeFile(audioPath, "audio.wav", diarizeController.signal);
    expect(timeoutSpy).toHaveBeenCalledTimes(2);
    expect(timeoutSpy.mock.calls[1]?.[0]).toBe(diarizeBaselineMs);
    expect(anySpy).toHaveBeenCalledTimes(1);
    const diarizeCombined = anySpy.mock.calls[0]?.[0] as AbortSignal[];
    expect(diarizeCombined).toHaveLength(2);
    expect(diarizeCombined).toContain(diarizeController.signal);
  });
});
