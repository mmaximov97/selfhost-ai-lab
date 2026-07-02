import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WhisperClient } from "../src/clients/whisper-client.js";

let server: Server | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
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
