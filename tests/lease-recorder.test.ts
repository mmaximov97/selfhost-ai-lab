import { describe, it, expect, vi, afterEach } from "vitest";
import { createServer, type Server } from "node:http";
import { createDatabase } from "../src/db/database.js";
import { createRepositories } from "../src/db/repositories.js";
import { makeLeaseRecorder } from "../src/usage/lease-recorder.js";
import { ModelManagerClient, type LeaseEvent } from "../src/clients/model-manager-client.js";

const event: LeaseEvent = {
  backend: "qwen",
  workload: "speech",
  restarted: true,
  acquireMs: 27_715,
  workMs: 6_160,
  ok: true,
  jobId: "job_abc",
};

describe("makeLeaseRecorder", () => {
  it("stores what withLease measured in lease_events", () => {
    const db = createDatabase(":memory:");
    const repos = createRepositories(db);

    makeLeaseRecorder(repos, { warn: vi.fn() })(event);

    const row = db.prepare("SELECT * FROM lease_events").get() as Record<string, unknown>;
    expect(row).toMatchObject({
      backend: "qwen",
      workload: "speech",
      restarted: 1,
      acquire_ms: 27_715,
      work_ms: 6_160,
      ok: 1,
      job_id: "job_abc",
    });
  });

  it("warns instead of throwing when the row cannot be written", () => {
    // The recorder runs inside withLease's finally, on the way out of finished work.
    // Throwing here would turn a lost statistics row into a lost transcription.
    const repos = {
      leaseEvents: {
        create: () => {
          throw new Error("database is locked");
        },
      },
    } as unknown as ReturnType<typeof createRepositories>;
    const warn = vi.fn();

    expect(() => makeLeaseRecorder(repos, { warn })(event)).not.toThrow();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][1]).toContain("lease");
  });
});

/** Sidecar stub answering `/lease` with a restart, and everything else emptily. */
function makeSidecar(): Promise<Server> {
  const server = createServer((req, res) => {
    req.on("data", () => {});
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(
        req.url === "/lease"
          ? { lease_id: "lease_test", expires_at: new Date(0).toISOString(), restarted: true }
          : {},
      ));
    });
  });
  return new Promise((resolve) => server.listen(0, () => resolve(server)));
}

let server: Server | undefined;
afterEach(() => { server?.close(); server = undefined; });

describe("a client wired the way the worker and the gateway wire it", () => {
  it("leaves a row behind for a lease that was taken and a lease whose work failed", async () => {
    // This is the join the whole feature rests on: what withLease measures has to
    // survive into the table unchanged, or the digest reports on nothing.
    const db = createDatabase(":memory:");
    const repos = createRepositories(db);
    server = await makeSidecar();
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const client = new ModelManagerClient(url, {
      recorder: makeLeaseRecorder(repos, { warn: vi.fn() }),
    });

    await client.withLease("speaches", "transcribe", async () => "text", undefined, "job_ok");
    await expect(
      client.withLease("qwen", "speech", async () => { throw new Error("boom"); }, undefined, "job_bad"),
    ).rejects.toThrow("boom");

    const rows = db.prepare("SELECT backend, workload, restarted, ok, job_id FROM lease_events ORDER BY id").all();
    expect(rows).toEqual([
      { backend: "speaches", workload: "transcribe", restarted: 1, ok: 1, job_id: "job_ok" },
      { backend: "qwen", workload: "speech", restarted: 1, ok: 0, job_id: "job_bad" },
    ]);
  });
});
