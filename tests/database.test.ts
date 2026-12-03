import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createDatabase } from "../src/db/database.js";
import { createRepositories } from "../src/db/repositories.js";

describe("database schema loading", () => {
  it("keeps schema.sql as the table definition source", () => {
    const databaseSource = readFileSync(new URL("../src/db/database.ts", import.meta.url), "utf8");

    expect(databaseSource).toContain("schema.sql");
    expect(databaseSource).not.toContain("CREATE TABLE");
  });

  it("creates all tables from the schema file", () => {
    const db = createDatabase(":memory:");

    const tables = db
      .prepare(
        `
          SELECT name
          FROM sqlite_master
          WHERE type = 'table'
          ORDER BY name
        `,
      )
      .all()
      .map((row) => (row as { name: string }).name);

    expect(tables).toEqual(["api_keys", "jobs",
      "lease_events", "model_aliases", "projects", "usage_events", "voice_profiles"]);

    db.close();
  });
});

describe("markCancelled", () => {
  function freshRepos() {
    const repos = createRepositories(createDatabase(":memory:"))
    const project = repos.projects.create("cancel")
    return { repos, projectId: project.id }
  }

  it("moves a queued job to cancelled and reports the prior status", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })

    expect(repos.jobs.markCancelled(job.id)).toEqual({ cancelled: true, previousStatus: "queued" })
    expect(repos.jobs.find(job.id)?.status).toBe("cancelled")
  })

  it("moves a running job to cancelled and reports the prior status", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })
    repos.jobs.markRunning(job.id)

    expect(repos.jobs.markCancelled(job.id)).toEqual({ cancelled: true, previousStatus: "running" })
    expect(repos.jobs.find(job.id)?.status).toBe("cancelled")
  })

  // The worker can call markSucceeded between the route reading the status and
  // writing the cancellation. Cancelling must never discard a result that already
  // arrived — the transcript is an hour of GPU time.
  it("refuses to cancel a job that already succeeded", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })
    repos.jobs.markSucceeded(job.id, { text: "done" })

    expect(repos.jobs.markCancelled(job.id)).toEqual({ cancelled: false, previousStatus: "succeeded" })
    expect(repos.jobs.find(job.id)?.status).toBe("succeeded")
    expect(repos.jobs.find(job.id)?.result).toEqual({ text: "done" })
  })

  it("refuses to cancel a job that already failed", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })
    repos.jobs.markFailed(job.id, "boom")

    expect(repos.jobs.markCancelled(job.id)).toEqual({ cancelled: false, previousStatus: "failed" })
    expect(repos.jobs.find(job.id)?.status).toBe("failed")
  })

  it("is idempotent on an already cancelled job", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })

    expect(repos.jobs.markCancelled(job.id)).toEqual({ cancelled: true, previousStatus: "queued" })
    expect(repos.jobs.markCancelled(job.id)).toEqual({ cancelled: false, previousStatus: "cancelled" })
  })

  it("reports false and a null previous status for a job that does not exist", () => {
    const { repos } = freshRepos()
    expect(repos.jobs.markCancelled("job_missing")).toEqual({ cancelled: false, previousStatus: null })
  })

  // NOTE: this does not, and cannot, prove atomicity by itself — this suite is
  // single-threaded and synchronous, and a real cross-process race (the worker's
  // markRunning landing between markCancelled's read and its write) would need a
  // second real OS process writing concurrently to demonstrate, which is out of
  // scope here for the same reason the suite stays free of Redis round-trips (see
  // vitest.config.ts / CLAUDE.md — no external-service dependence for one test).
  // What this pins is the return-value contract markCancelled's docblock promises:
  // previousStatus and cancelled both come from the one call that did the read and
  // the write, not from a separate `find()` taken by the caller beforehand — the
  // actual atomicity guarantee lives in `.immediate()` and is exercised, not
  // re-proven, every time this call runs.
  it("returns previousStatus and cancelled together from the single call, not a separate read", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })
    repos.jobs.markRunning(job.id)

    const outcome = repos.jobs.markCancelled(job.id)

    expect(outcome).toEqual({ cancelled: true, previousStatus: "running" })
  })
})

describe("markSucceeded", () => {
  function freshRepos() {
    const repos = createRepositories(createDatabase(":memory:"))
    const project = repos.projects.create("succeed")
    return { repos, projectId: project.id }
  }

  // This path carries every successful job in the system — proving it still
  // works plainly is the more important half of the narrowing below.
  it("writes an ordinary success normally", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })
    repos.jobs.markRunning(job.id)

    repos.jobs.markSucceeded(job.id, { text: "done" })

    const updated = repos.jobs.find(job.id)
    expect(updated?.status).toBe("succeeded")
    expect(updated?.result).toEqual({ text: "done" })
  })

  // A cancellation can land (from the route, a separate OS process) exactly as the
  // worker's own attempt is finishing, with no abort ever firing on the worker's
  // side. The row must keep telling the truth: the user cancelled it, and a result
  // arriving after that must not overwrite it with a fabricated "succeeded".
  it("does not resurrect a row already cancelled", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })
    repos.jobs.markRunning(job.id)
    repos.jobs.markCancelled(job.id)

    repos.jobs.markSucceeded(job.id, { text: "done" })

    const updated = repos.jobs.find(job.id)
    expect(updated?.status).toBe("cancelled")
    expect(updated?.result).toBeNull()
  })
})

describe("markFailed", () => {
  function freshRepos() {
    const repos = createRepositories(createDatabase(":memory:"))
    const project = repos.projects.create("fail")
    return { repos, projectId: project.id }
  }

  // Mirrors markSucceeded's "writes an ordinary success normally" — the common
  // path has to keep working plainly, same as there.
  it("writes an ordinary failure normally", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })
    repos.jobs.markRunning(job.id)

    repos.jobs.markFailed(job.id, "boom")

    const updated = repos.jobs.find(job.id)
    expect(updated?.status).toBe("failed")
    expect(updated?.error).toBe("boom")
  })

  // Mirror of markSucceeded's "does not resurrect a row already cancelled": a
  // cancellation can land exactly as the worker's own attempt is finishing with
  // an error, with no abort ever firing on the worker's side. Overwriting the
  // row here is worse than the equivalent success case in one respect —
  // src/monitor/db.ts selects status = 'failed' and pages an operator with an
  // outage alert, so an unguarded write here turns a cancel button into a
  // false page.
  it("does not resurrect a row already cancelled", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })
    repos.jobs.markRunning(job.id)
    repos.jobs.markCancelled(job.id)

    repos.jobs.markFailed(job.id, "boom")

    const updated = repos.jobs.find(job.id)
    expect(updated?.status).toBe("cancelled")
    expect(updated?.error).toBeNull()
  })
})

describe("markRunning", () => {
  function freshRepos() {
    const repos = createRepositories(createDatabase(":memory:"))
    const project = repos.projects.create("running")
    return { repos, projectId: project.id }
  }

  it("moves a queued job to running", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })

    expect(repos.jobs.markRunning(job.id)).toBe(true)
    expect(repos.jobs.find(job.id)?.status).toBe("running")
  })

  // The narrowing this guards (C1): recordFailedAttempt deliberately leaves a
  // failed attempt's row `running` between backoff attempts (the 2026-08-17
  // incident fix). If a cancellation lands in that window, the row moves to
  // `cancelled` — and without this guard, BullMQ's next attempt would call
  // markRunning again and flip it straight back to `running`, clearing
  // finished_at and letting the job finish for real, `succeeded`, after the
  // user cancelled it.
  it("refuses to resurrect a row cancelled between backoff attempts", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })
    expect(repos.jobs.markRunning(job.id)).toBe(true) // attempt 1 starts
    repos.jobs.markCancelled(job.id) // user cancels while attempt 1 waits out its backoff

    expect(repos.jobs.markRunning(job.id)).toBe(false) // attempt 2 tries to start

    const row = repos.jobs.find(job.id)
    expect(row?.status).toBe("cancelled")
    expect(row?.finishedAt).not.toBeNull()
  })

  // The guard must not become a general "no restarting a running job" rule —
  // an ordinary retry (nothing cancelled) has to keep working exactly as
  // before, same as the six original recordFailedAttempt tests assume.
  it("lets an ordinary retry proceed when nothing was cancelled", () => {
    const { repos, projectId } = freshRepos()
    const job = repos.jobs.create(projectId, "audio.transcription", { filePath: "/tmp/a.wav" })
    expect(repos.jobs.markRunning(job.id)).toBe(true) // attempt 1

    expect(repos.jobs.markRunning(job.id)).toBe(true) // attempt 2, ordinary retry

    const row = repos.jobs.find(job.id)
    expect(row?.status).toBe("running")
    expect(row?.finishedAt).toBeNull()
  })
})
