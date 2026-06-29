import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiKey } from "../src/auth/api-keys.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { createDatabase } from "../src/db/database.js";
import { createRepositories } from "../src/db/repositories.js";
import { makeTestApp } from "./helpers/test-app.js";

function jobPayload(type = "chat.completion") {
  return {
    type,
    request: {
      model: "local/agent",
      messages: [{ role: "user", content: "hi" }],
    },
  };
}

describe("jobs API", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("creates and fetches a queued job for the owning project", async () => {
    app = await makeTestApp();
    const project = app.repos.projects.create("jobs");
    const key = createApiKey("jobs key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const createRes = await app.inject({
      method: "POST",
      url: "/v1/jobs",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: jobPayload(),
    });

    expect(createRes.statusCode).toBe(202);
    const created = createRes.json();
    expect(created).toMatchObject({
      object: "job",
      type: "chat.completion",
      status: "queued",
      result: null,
      error: null,
      started_at: null,
      finished_at: null,
    });

    const getRes = await app.inject({
      method: "GET",
      url: `/v1/jobs/${created.id}`,
      headers: { authorization: `Bearer ${key.plaintext}` },
    });

    expect(getRes.statusCode).toBe(200);
    expect(getRes.json()).toMatchObject({
      id: created.id,
      object: "job",
      type: "chat.completion",
      status: "queued",
    });
    expect(app.repos.jobs.find(created.id)?.request).toEqual(jobPayload().request);
  });

  it("enqueues jobs when a queue is configured", async () => {
    const queue = {
      add: vi.fn(async () => undefined),
      getWaitingCount: vi.fn(async () => 0),
    };
    app = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
      }),
      jobQueue: queue,
    });
    const project = app.repos.projects.create("queued");
    const key = createApiKey("jobs key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const createRes = await app.inject({
      method: "POST",
      url: "/v1/jobs",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: jobPayload(),
    });

    const jobId = createRes.json().id;
    expect(createRes.statusCode).toBe(202);
    expect(queue.add).toHaveBeenCalledWith(
      "chat.completion",
      { jobId, type: "chat.completion" },
      { jobId, removeOnComplete: 100, removeOnFail: 100, attempts: 3, backoff: { type: "exponential", delay: 5000 } },
    );
  });

  it("marks the job failed when enqueueing fails", async () => {
    const queue = {
      add: vi.fn(async () => {
        throw new Error("redis unavailable");
      }),
      getWaitingCount: vi.fn(async () => 0),
    };
    app = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
      }),
      jobQueue: queue,
    });
    const project = app.repos.projects.create("queue-failure");
    const key = createApiKey("jobs key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await app.inject({
      method: "POST",
      url: "/v1/jobs",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: jobPayload(),
    });

    const created = res.json();
    expect(res.statusCode).toBe(202);
    expect(created).toMatchObject({
      status: "failed",
      error: "Failed to enqueue job: redis unavailable",
    });
    expect(app.repos.jobs.find(created.id)).toMatchObject({
      status: "failed",
      error: "Failed to enqueue job: redis unavailable",
    });
  });

  it("requires the scope matching the job type", async () => {
    app = await makeTestApp();
    const project = app.repos.projects.create("job-scope");
    const key = createApiKey("chat-only key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });
    const beforeCount = app.repos.jobs.count();

    const res = await app.inject({
      method: "POST",
      url: "/v1/jobs",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: jobPayload("audio.transcription"),
    });

    expect(res.statusCode).toBe(403);
    expect(app.repos.jobs.count()).toBe(beforeCount);
  });

  it("prevents projects from reading each other's jobs", async () => {
    app = await makeTestApp();
    const ownerProject = app.repos.projects.create("owner");
    const otherProject = app.repos.projects.create("other");
    const ownerKey = createApiKey("owner key", ["chat"]);
    const otherKey = createApiKey("other key", ["chat"]);
    app.repos.apiKeys.create({ projectId: ownerProject.id, ...ownerKey.record });
    app.repos.apiKeys.create({ projectId: otherProject.id, ...otherKey.record });
    const job = app.repos.jobs.create(ownerProject.id, "chat.completion", jobPayload().request);

    const res = await app.inject({
      method: "GET",
      url: `/v1/jobs/${job.id}`,
      headers: { authorization: `Bearer ${otherKey.plaintext}` },
    });

    expect(res.statusCode).toBe(403);
  });

  it("allows admin keys to read jobs across projects", async () => {
    app = await makeTestApp();
    const ownerProject = app.repos.projects.create("admin-owner");
    const adminProject = app.repos.projects.create("admin-project");
    const adminKey = createApiKey("admin key", ["admin"]);
    app.repos.apiKeys.create({ projectId: adminProject.id, ...adminKey.record });
    const job = app.repos.jobs.create(ownerProject.id, "chat.completion", jobPayload().request);

    const res = await app.inject({
      method: "GET",
      url: `/v1/jobs/${job.id}`,
      headers: { authorization: `Bearer ${adminKey.plaintext}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: job.id, status: "queued" });
  });

  it("rejects invalid job creation payloads with a client error", async () => {
    app = await makeTestApp();
    const project = app.repos.projects.create("invalid-job");
    const key = createApiKey("jobs key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await app.inject({
      method: "POST",
      url: "/v1/jobs",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { type: "chat.completion" },
    });

    expect(res.statusCode).toBe(400);
  });

  it("round-trips job repository state transitions", () => {
    const db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const project = repos.projects.create("job-transitions");
    const job = repos.jobs.create(project.id, "chat.completion", jobPayload().request);

    repos.jobs.markRunning(job.id);
    const running = repos.jobs.find(job.id);
    expect(running).toMatchObject({
      id: job.id,
      status: "running",
      error: null,
      result: null,
    });
    expect(running?.startedAt).toEqual(expect.any(String));
    expect(running?.finishedAt).toBeNull();

    repos.jobs.markSucceeded(job.id, { ok: true });
    expect(repos.jobs.find(job.id)).toMatchObject({
      id: job.id,
      status: "succeeded",
      result: { ok: true },
      error: null,
      finishedAt: expect.any(String),
    });

    repos.jobs.markFailed(job.id, "forced failure");
    expect(repos.jobs.find(job.id)).toMatchObject({
      id: job.id,
      status: "failed",
      error: "forced failure",
      result: null,
      finishedAt: expect.any(String),
    });

    db.close();
  });

  it("audioSpeechSchema applies defaults and rejects bad input", async () => {
    const { audioSpeechSchema } = await import("../src/jobs/job-types.js");

    const parsed = audioSpeechSchema.parse({ speaker_wav: "/p.wav", input: "Привет" });
    expect(parsed).toMatchObject({
      provider: "xtts",
      speaker_wav: "/p.wav",
      input: "Привет",
      language: "ru",
      response_format: "wav",
    });
    expect(parsed.speed).toBeUndefined();

    expect(() => audioSpeechSchema.parse({ speaker_wav: "", input: "x" })).toThrow();
    expect(() =>
      audioSpeechSchema.parse({ speaker_wav: "/p.wav", input: "x".repeat(5001) }),
    ).toThrow();
  });

  it("serves the wav output of a succeeded audio.speech job", async () => {
    const os = await import("node:os");
    const fsp = await import("node:fs/promises");
    const path = await import("node:path");

    app = await makeTestApp();
    const project = app.repos.projects.create("speech-output");
    const key = createApiKey("tts key", ["tts"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const wavPath = path.join(os.tmpdir(), `ai-lab-test-${Date.now()}.wav`);
    await fsp.writeFile(wavPath, Buffer.from("RIFFfakewav"));
    const job = app.repos.jobs.create(project.id, "audio.speech", { speaker_wav: "x", input: "hi" });
    app.repos.jobs.markSucceeded(job.id, { audio_path: wavPath, duration_seconds: null, content_type: "audio/wav" });

    const res = await app.inject({
      method: "GET",
      url: `/v1/jobs/${job.id}/output`,
      headers: { authorization: `Bearer ${key.plaintext}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("audio/wav");
    expect(res.body).toContain("RIFF");
    await fsp.unlink(wavPath).catch(() => {});
  });
});
