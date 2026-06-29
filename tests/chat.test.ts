import { afterEach, describe, expect, it, vi } from "vitest";
import { createApiKey } from "../src/auth/api-keys.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { makeFakeLlamaServer } from "./helpers/fake-backends.js";
import type { ModelManagerClient } from "../src/clients/model-manager-client.js";

describe("/v1/chat/completions", () => {
  let gateway: Awaited<ReturnType<typeof buildApp>> | undefined;
  let fake: Awaited<ReturnType<typeof makeFakeLlamaServer>> | undefined;

  afterEach(async () => {
    await gateway?.close();
    await fake?.app.close();
    gateway = undefined;
    fake = undefined;
  });

  async function makeGateway() {
    fake = await makeFakeLlamaServer();
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        LLAMA_BASE_URL: fake.baseUrl,
      }),
    });
    return gateway;
  }

  it("proxies forced tool calls and records usage", async () => {
    const app = await makeGateway();
    const project = app.repos.projects.create("chat-test");
    const key = createApiKey("chat key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });
    app.repos.modelAliases.upsert("local/agent", "fake-qwen.gguf", [
      "chat",
      "tools",
      "json_schema",
    ]);

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: {
        model: "local/agent",
        messages: [{ role: "user", content: "return ok" }],
        tools: [
          {
            type: "function",
            function: { name: "submit_result", parameters: { type: "object" } },
          },
        ],
        tool_choice: { type: "function", function: { name: "submit_result" } },
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      model: "local/agent",
      choices: [
        {
          message: {
            tool_calls: [
              {
                function: {
                  arguments: "{\"ok\":true}",
                },
              },
            ],
          },
        },
      ],
    });
    expect(app.repos.usage.list()).toMatchObject([
      {
        projectId: project.id,
        endpoint: "/v1/chat/completions",
        model: "local/agent",
        inputTokens: 11,
        outputTokens: 7,
        statusCode: 200,
      },
    ]);
  });

  it("does not require extra capabilities for no-op tool and text response options", async () => {
    const app = await makeGateway();
    const project = app.repos.projects.create("plain-chat");
    const key = createApiKey("chat key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });
    app.repos.modelAliases.upsert("local/plain", "fake-plain.gguf", ["chat"]);

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: {
        model: "local/plain",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        tool_choice: "none",
        response_format: { type: "text" },
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ model: "local/plain" });
  });

  it("rejects chat when key lacks chat scope", async () => {
    const app = await makeGateway();
    const project = app.repos.projects.create("no-chat");
    const key = createApiKey("stt key", ["stt"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });
    app.repos.modelAliases.upsert("local/agent", "fake-qwen.gguf", ["chat"]);

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { model: "local/agent", messages: [{ role: "user", content: "hi" }] },
    });

    expect(res.statusCode).toBe(403);
    expect(app.repos.usage.count()).toBe(0);
  });

  it("rejects unknown and unsupported chat models", async () => {
    const app = await makeGateway();
    const project = app.repos.projects.create("bad-model");
    const key = createApiKey("chat key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });
    app.repos.modelAliases.upsert("local/stt", "fake-whisper.bin", ["stt"]);

    const unknown = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { model: "local/missing", messages: [{ role: "user", content: "hi" }] },
    });
    const unsupported = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { model: "local/stt", messages: [{ role: "user", content: "hi" }] },
    });

    expect(unknown.statusCode).toBe(404);
    expect(unsupported.statusCode).toBe(422);
    expect(app.repos.usage.count()).toBe(0);
  });

  it("returns invalid_request for malformed chat payloads", async () => {
    const app = await makeGateway();
    const project = app.repos.projects.create("malformed-chat");
    const key = createApiKey("chat key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { model: "local/agent", messages: "not-an-array" },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: {
        code: "invalid_request",
      },
    });
    expect(app.repos.usage.count()).toBe(0);
  });

  it("records failed backend calls", async () => {
    const app = await makeGateway();
    const project = app.repos.projects.create("backend-failure");
    const key = createApiKey("chat key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });
    app.repos.modelAliases.upsert("local/agent", "fake-qwen.gguf", ["chat"]);

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: {
        model: "local/agent",
        messages: [{ role: "user", content: "hi" }],
        force_status: 500,
      },
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: {
        code: "backend_unavailable",
      },
    });
    expect(app.repos.usage.list()).toMatchObject([
      {
        endpoint: "/v1/chat/completions",
        model: "local/agent",
        inputTokens: null,
        outputTokens: null,
        statusCode: 503,
      },
    ]);
  });

  it("proxies streaming chat completions as event streams and records usage", async () => {
    const app = await makeGateway();
    const project = app.repos.projects.create("stream-chat");
    const key = createApiKey("chat key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });
    app.repos.modelAliases.upsert("local/agent", "fake-qwen.gguf", ["chat"]);

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: {
        model: "local/agent",
        messages: [{ role: "user", content: "stream hi" }],
        stream: true,
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/event-stream");
    expect(res.body).toContain("data: ");
    expect(res.body).toContain("streamed mention fake-qwen.gguf");
    expect(res.body).toContain('"model":"local/agent"');
    expect(res.body).not.toContain('"model":"fake-qwen.gguf"');
    expect(res.body).toContain("data: [DONE]");
    expect(app.repos.usage.list()).toMatchObject([
      {
        endpoint: "/v1/chat/completions",
        model: "local/agent",
        inputTokens: null,
        outputTokens: null,
        statusCode: 200,
      },
    ]);
  });

  it("records failed streaming calls when the stream errors", async () => {
    const app = await makeGateway();
    const project = app.repos.projects.create("stream-failure");
    const key = createApiKey("chat key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });
    app.repos.modelAliases.upsert("local/agent", "fake-qwen.gguf", ["chat"]);

    await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: {
        model: "local/agent",
        messages: [{ role: "user", content: "stream fail" }],
        stream: true,
        force_stream_error: true,
      },
    });

    expect(app.repos.usage.list()).toMatchObject([
      {
        endpoint: "/v1/chat/completions",
        model: "local/agent",
        statusCode: 502,
      },
    ]);
  });

  it("maps backend transport failures to backend_unavailable", async () => {
    const app = await makeGateway();
    const project = app.repos.projects.create("transport-failure");
    const key = createApiKey("chat key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });
    app.repos.modelAliases.upsert("local/agent", "fake-qwen.gguf", ["chat"]);

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: {
        model: "local/agent",
        messages: [{ role: "user", content: "hi" }],
        force_network_error: true,
      },
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({
      error: {
        code: "backend_unavailable",
      },
    });
    expect(app.repos.usage.list()).toMatchObject([
      {
        endpoint: "/v1/chat/completions",
        model: "local/agent",
        statusCode: 503,
      },
    ]);
  });

  it("maps invalid backend JSON to backend_bad_response", async () => {
    const app = await makeGateway();
    const project = app.repos.projects.create("bad-json");
    const key = createApiKey("chat key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...key.record });
    app.repos.modelAliases.upsert("local/agent", "fake-qwen.gguf", ["chat"]);

    const res = await app.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: {
        model: "local/agent",
        messages: [{ role: "user", content: "hi" }],
        force_invalid_json: true,
      },
    });

    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({
      error: {
        code: "backend_bad_response",
      },
    });
    expect(app.repos.usage.list()).toMatchObject([
      {
        endpoint: "/v1/chat/completions",
        model: "local/agent",
        statusCode: 502,
      },
    ]);
  });
});

describe("chat completions fast-path / slow-path", () => {
  let gateway: Awaited<ReturnType<typeof buildApp>> | undefined;
  let fake: Awaited<ReturnType<typeof makeFakeLlamaServer>> | undefined;

  afterEach(async () => {
    await gateway?.close();
    await fake?.app.close();
    gateway = undefined;
    fake = undefined;
  });

  it("returns 200 synchronously when llama active and queue empty", async () => {
    fake = await makeFakeLlamaServer();
    const mockModelManager = {
      status: vi.fn().mockResolvedValue({
        active_backends: ["llama"], switching: false, profile: "constrained_gpu",
      }),
      activate: vi.fn(),
    } as unknown as ModelManagerClient;

    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        LLAMA_BASE_URL: fake.baseUrl,
      }),
      modelManager: mockModelManager,
    });

    const project = gateway.repos.projects.create("fp-test");
    const key = createApiKey("fp key", ["chat"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });
    gateway.repos.modelAliases.upsert("local/agent", "fake.gguf", ["chat"]);

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { model: "local/agent", messages: [{ role: "user", content: "hi" }] },
    });
    expect(res.statusCode).toBe(200);
  });

  it("returns 202 with job_id when llama is not active", async () => {
    const mockModelManager = {
      status: vi.fn().mockResolvedValue({
        active_backends: [], switching: false, profile: "constrained_gpu",
      }),
      activate: vi.fn(),
    } as unknown as ModelManagerClient;

    const mockJobQueue = {
      add: vi.fn().mockResolvedValue({}),
      getWaitingCount: vi.fn().mockResolvedValue(0),
    };

    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
      }),
      modelManager: mockModelManager,
      jobQueue: mockJobQueue as any,
    });

    const project = gateway.repos.projects.create("sp-test");
    const key = createApiKey("sp key", ["chat"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });
    gateway.repos.modelAliases.upsert("local/agent", "fake.gguf", ["chat"]);

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/chat/completions",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { model: "local/agent", messages: [{ role: "user", content: "hi" }] },
    });
    expect(res.statusCode).toBe(202);
    expect(res.json()).toMatchObject({ status: "queued" });
  });
});
