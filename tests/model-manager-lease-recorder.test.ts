import { describe, it, expect, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { ModelManagerClient, type LeaseEvent } from "../src/clients/model-manager-client.js";

/** Sidecar stub: `/lease` answers after `acquireDelayMs`, everything else instantly. */
function makeSidecar(acquireDelayMs: number, restarted = false) {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => { body += c; });
    req.on("end", () => {
      const reply = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(
          req.url === "/lease"
            ? { lease_id: "lease_test", expires_at: new Date(0).toISOString(), restarted }
            : {},
        ));
      };
      if (req.url === "/lease" && acquireDelayMs > 0) setTimeout(reply, acquireDelayMs);
      else reply();
    });
  });
  return new Promise<Server>((resolve) => server.listen(0, () => resolve(server)));
}

const urlOf = (s: Server) => `http://127.0.0.1:${(s.address() as { port: number }).port}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

describe("ModelManagerClient.withLease accounting", () => {
  it("separates waiting for the GPU from doing the work", async () => {
    // The whole point of the accounting: a slow reply means a backend restart,
    // and that time must not be charged to the work. Yesterday's voice-bot turn
    // was 72s wall of which ~60s was this wait — indistinguishable without the split.
    server = await makeSidecar(120);
    const events: LeaseEvent[] = [];
    const client = new ModelManagerClient(urlOf(server), { recorder: (e) => events.push(e) });

    await client.withLease("qwen", "speech", async () => { await sleep(200); return "wav"; });

    expect(events).toHaveLength(1);
    expect(events[0].acquireMs).toBeGreaterThanOrEqual(100);
    expect(events[0].acquireMs).toBeLessThan(200);
    expect(events[0].workMs).toBeGreaterThanOrEqual(180);
  });
});
