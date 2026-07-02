import { describe, it, expect, afterEach } from "vitest";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { ModelManagerClient } from "../src/clients/model-manager-client.js";

function makeServer(handler: (url: string, method: string, body: string) => { status: number; body: string }) {
  const server = createServer((req, res) => {
    let data = "";
    req.on("data", (chunk) => { data += chunk; });
    req.on("end", () => {
      const result = handler(req.url ?? "/", req.method ?? "GET", data);
      res.writeHead(result.status, { "Content-Type": "application/json" });
      res.end(result.body);
    });
  });
  return new Promise<Server>((resolve) => server.listen(0, () => resolve(server)));
}

function serverUrl(server: Server): string {
  const addr = server.address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}

describe("ModelManagerClient", () => {
  let server: Server;
  let client: ModelManagerClient;

  afterEach(() => { server?.close(); });

  it("status() returns parsed status object", async () => {
    server = await makeServer(() => ({
      status: 200,
      body: JSON.stringify({ profile: "constrained_gpu", active_backends: ["llama"], switching: false }),
    }));
    client = new ModelManagerClient(serverUrl(server));

    const status = await client.status();
    expect(status.profile).toBe("constrained_gpu");
    expect(status.active_backends).toEqual(["llama"]);
    expect(status.switching).toBe(false);
  });

  it("activate() resolves on 200", async () => {
    server = await makeServer((url, method, body) => {
      expect(url).toBe("/activate");
      expect(method).toBe("POST");
      expect(JSON.parse(body)).toEqual({ backend: "llama" });
      return { status: 200, body: "{}" };
    });
    client = new ModelManagerClient(serverUrl(server));

    await expect(client.activate("llama")).resolves.toBeUndefined();
  });

  it("activate() throws on 408 timeout", async () => {
    server = await makeServer(() => ({ status: 408, body: '{"error":"Model switch timed out"}' }));
    client = new ModelManagerClient(serverUrl(server));

    await expect(client.activate("xtts")).rejects.toThrow("Model switch timed out");
  });

  it("activate() throws on 503 unavailable", async () => {
    server = await makeServer(() => ({ status: 503, body: '{"error":"Model Manager unavailable"}' }));
    client = new ModelManagerClient(serverUrl(server));

    await expect(client.activate("llama")).rejects.toThrow("Model Manager unavailable");
  });

  it("restart() POSTs the backend to /restart and resolves on 200", async () => {
    server = await makeServer((url, method, body) => {
      expect(url).toBe("/restart");
      expect(method).toBe("POST");
      expect(JSON.parse(body)).toEqual({ backend: "speaches" });
      return { status: 200, body: "{}" };
    });
    client = new ModelManagerClient(serverUrl(server));

    await expect(client.restart("speaches")).resolves.toBeUndefined();
  });

  it("restart() surfaces the error body on non-2xx", async () => {
    server = await makeServer(() => ({ status: 408, body: '{"error":"backend did not become ready after restart"}' }));
    client = new ModelManagerClient(serverUrl(server));

    await expect(client.restart("speaches")).rejects.toThrow("backend did not become ready after restart");
  });
});
