import { beforeEach, describe, expect, it } from "vitest";
import { createDatabase } from "../src/db/database.js";
import { createRepositories } from "../src/db/repositories.js";
import { registry } from "../src/metrics.js";
import { recordUsage } from "../src/usage/usage-service.js";

describe("usage service", () => {
  beforeEach(() => {
    registry.resetMetrics();
  });

  it("records successful and failed calls", async () => {
    const db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const project = repos.projects.create("usage-test");
    const key = repos.apiKeys.create({
      projectId: project.id,
      name: "usage key",
      prefix: "ailab_usage",
      keyHash: "sha256:abc",
      scopes: ["chat"],
      rateLimitPerMinute: 60,
      concurrencyLimit: 2,
    });

    recordUsage(repos, {
      projectId: project.id,
      apiKeyId: key.id,
      endpoint: "/v1/chat/completions",
      model: "local/agent",
      inputTokens: 10,
      outputTokens: 5,
      durationMs: 123,
      statusCode: 200,
    });

    recordUsage(repos, {
      projectId: project.id,
      apiKeyId: key.id,
      endpoint: "/v1/chat/completions",
      model: "local/agent",
      durationMs: 45,
      statusCode: 503,
    });

    expect(repos.usage.count()).toBe(2);
    expect(repos.usage.list()).toMatchObject([
      {
        projectId: project.id,
        apiKeyId: key.id,
        endpoint: "/v1/chat/completions",
        model: "local/agent",
        inputTokens: 10,
        outputTokens: 5,
        durationMs: 123,
        statusCode: 200,
      },
      {
        projectId: project.id,
        apiKeyId: key.id,
        endpoint: "/v1/chat/completions",
        model: "local/agent",
        inputTokens: null,
        outputTokens: null,
        durationMs: 45,
        statusCode: 503,
      },
    ]);

    const metrics = await registry.metrics();
    expect(metrics).toContain('ai_lab_llm_tokens_total{direction="input",model="local/agent"} 10');
    expect(metrics).toContain('ai_lab_llm_tokens_total{direction="output",model="local/agent"} 5');

    db.close();
  });

  it("records audio seconds for audio usage", async () => {
    const db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const project = repos.projects.create("audio-usage-test");
    const key = repos.apiKeys.create({
      projectId: project.id,
      name: "audio key",
      prefix: "ailab_audio_usage",
      keyHash: "sha256:abc",
      scopes: ["stt"],
      rateLimitPerMinute: 60,
      concurrencyLimit: 2,
    });

    recordUsage(repos, {
      projectId: project.id,
      apiKeyId: key.id,
      endpoint: "/v1/audio/transcriptions",
      model: "local/stt",
      audioSeconds: 2.5,
      durationMs: 500,
      statusCode: 200,
    });

    const metrics = await registry.metrics();
    expect(metrics).toContain('ai_lab_audio_seconds_total{direction="input",model="local/stt"} 2.5');

    db.close();
  });
});
