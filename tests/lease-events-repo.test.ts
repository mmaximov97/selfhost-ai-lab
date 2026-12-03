import { describe, it, expect } from "vitest";
import { createDatabase } from "../src/db/database.js";
import { createRepositories } from "../src/db/repositories.js";

describe("leaseEvents repository", () => {
  it("stores one row per lease with the phases kept apart", () => {
    // The digest answers "how much time went to restarts" and "was this job slow
    // because of the model or the wait" off these two columns. Collapsing them into
    // one duration would make both questions unanswerable after the fact.
    const db = createDatabase(":memory:");
    const repos = createRepositories(db);

    repos.leaseEvents.create({
      backend: "qwen",
      workload: "speech",
      restarted: true,
      acquireMs: 27_715,
      workMs: 6_160,
      ok: true,
      jobId: "job_abc",
    });

    const row = db.prepare("SELECT * FROM lease_events").get() as Record<string, unknown>;
    expect(row.backend).toBe("qwen");
    expect(row.workload).toBe("speech");
    expect(row.restarted).toBe(1);
    expect(row.acquire_ms).toBe(27_715);
    expect(row.work_ms).toBe(6_160);
    expect(row.ok).toBe(1);
    expect(row.job_id).toBe("job_abc");
    expect(typeof row.created_at).toBe("string");
  });

  it("accepts a lease with no job behind it", () => {
    // The gateway takes leases for sync TTS, where there is no job row to point at.
    const db = createDatabase(":memory:");
    const repos = createRepositories(db);

    repos.leaseEvents.create({
      backend: "speaches",
      workload: "tts",
      restarted: false,
      acquireMs: 104,
      workMs: 2_300,
      ok: false,
      jobId: null,
    });

    const row = db.prepare("SELECT job_id, restarted, ok FROM lease_events").get() as Record<string, unknown>;
    expect(row.job_id).toBeNull();
    expect(row.restarted).toBe(0);
    expect(row.ok).toBe(0);
  });
});
