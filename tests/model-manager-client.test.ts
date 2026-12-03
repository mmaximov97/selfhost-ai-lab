import { describe, it, expect, afterEach, vi } from "vitest";
import { createServer } from "node:http";
import type { Server } from "node:http";
import { ModelManagerClient } from "../src/clients/model-manager-client.js";
import { ApiError } from "../src/errors.js";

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

    await expect(client.activate("qwen")).rejects.toThrow("Model switch timed out");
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

describe("withLease", () => {
  it("acquires, runs, and releases", async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/lease")) {
        return new Response(JSON.stringify({ lease_id: "lease_1", expires_at: 123 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new ModelManagerClient("http://mm:8090");
    const result = await client.withLease("speaches", "transcribe", async () => "done");

    expect(result).toBe("done");
    expect(calls).toEqual([
      "POST http://mm:8090/lease",
      "DELETE http://mm:8090/lease/lease_1",
    ]);
    vi.unstubAllGlobals();
  });

  it("releases even when the body throws", async () => {
    const calls: string[] = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`);
      if (url.endsWith("/lease")) {
        return new Response(JSON.stringify({ lease_id: "lease_2", expires_at: 1 }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));

    const client = new ModelManagerClient("http://mm:8090");
    await expect(
      client.withLease("qwen", "speech", async () => { throw new Error("boom"); }),
    ).rejects.toThrow("boom");
    expect(calls).toContain("DELETE http://mm:8090/lease/lease_2");
    vi.unstubAllGlobals();
  });

  it("surfaces a 503 from the manager", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "No VRAM available for llama; held by: qwen/speech" }), { status: 503 })));
    const client = new ModelManagerClient("http://mm:8090");
    await expect(client.lease("llama", "chat")).rejects.toThrow(/No VRAM available/);
    vi.unstubAllGlobals();
  });
});

describe("lease error typing (I2 — retryable 503)", () => {
  it("throws ApiError with statusCode 503 when the manager returns 503", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "No VRAM available for llama; held by: qwen/speech" }), { status: 503 })))
    const client = new ModelManagerClient("http://mm:8090")
    const err = await client.lease("llama", "chat").catch(e => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.statusCode).toBe(503)
    expect(err.message).toMatch(/No VRAM available/)
    vi.unstubAllGlobals()
  })

  it("preserves a non-503 status (e.g. 400) so the worker does NOT retry it", async () => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      new Response(JSON.stringify({ error: "Backend fish has no declared cost for workload speech" }), { status: 400 })))
    const client = new ModelManagerClient("http://mm:8090")
    const err = await client.lease("fish", "speech").catch(e => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.statusCode).toBe(400)
    vi.unstubAllGlobals()
  })

  it("does not throw a SyntaxError on a non-JSON error body", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("502 Bad Gateway", { status: 502 })))
    const client = new ModelManagerClient("http://mm:8090")
    const err = await client.lease("llama", "chat").catch(e => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.statusCode).toBe(502)
    vi.unstubAllGlobals()
  })

  it("maps a network failure to a retryable ApiError 503", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("ECONNREFUSED") }))
    const client = new ModelManagerClient("http://mm:8090")
    const err = await client.lease("llama", "chat").catch(e => e)
    expect(err).toBeInstanceOf(ApiError)
    expect(err.statusCode).toBe(503)
    vi.unstubAllGlobals()
  })
})

describe("withLease auto-renewal (I1 — long jobs keep their lease)", () => {
  it("renews the lease while fn is still running, then releases", async () => {
    const calls: string[] = []
    vi.stubGlobal("fetch", vi.fn(async (url: string, init?: RequestInit) => {
      calls.push(`${init?.method ?? "GET"} ${url}`)
      if (url.endsWith("/lease")) return new Response(JSON.stringify({ lease_id: "L", expires_at: 0 }), { status: 200 })
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }))
    const client = new ModelManagerClient("http://mm:8090")
    // ttlMs 40 → renew every ~20ms; fn runs ~70ms → at least one renew must fire.
    const result = await client.withLease("speaches", "transcribe",
      () => new Promise<string>(r => setTimeout(() => r("done"), 70)), 40)
    expect(result).toBe("done")
    expect(calls.some(c => c.includes("/lease/L/renew"))).toBe(true)
    expect(calls[0]).toBe("POST http://mm:8090/lease")
    expect(calls[calls.length - 1]).toBe("DELETE http://mm:8090/lease/L")
    vi.unstubAllGlobals()
  })
})
