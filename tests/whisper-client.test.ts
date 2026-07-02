import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { WhisperClient } from "../src/clients/whisper-client.js";

let server: Server | undefined;

afterEach(() => {
  server?.close();
  server = undefined;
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
