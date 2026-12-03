import { afterEach, describe, expect, it } from "vitest";
import { createApiKey } from "../src/auth/api-keys.js";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { makeFakeS1MiniServer, makeFakeWhisperServer } from "./helpers/fake-backends.js";
import { multipartBody } from "./helpers/multipart.js";
import type { ModelManagerClient } from "../src/clients/model-manager-client.js";

describe("dictate route", () => {
  let gateway: Awaited<ReturnType<typeof buildApp>> | undefined;
  let whisper: Awaited<ReturnType<typeof makeFakeWhisperServer>> | undefined;
  let s1mini: Awaited<ReturnType<typeof makeFakeS1MiniServer>> | undefined;

  afterEach(async () => {
    await gateway?.close();
    await whisper?.app.close();
    await s1mini?.app.close();
    gateway = undefined;
    whisper = undefined;
    s1mini = undefined;
  });

  function audioPayload() {
    return multipartBody([
      { name: "file", filename: "voice.wav", contentType: "audio/wav", bytes: new Uint8Array([1, 2, 3]) },
    ]);
  }

  it("returns s1-mini-cleaned text on the happy path", async () => {
    whisper = await makeFakeWhisperServer();
    s1mini = await makeFakeS1MiniServer({ reply: () => "Recognized speech." });
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        WHISPER_BASE_URL: whisper.baseUrl,
        S1MINI_BASE_URL: s1mini.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("dictate");
    const key = createApiKey("dictate key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const payload = audioPayload();
    const res = await gateway.inject({
      method: "POST",
      url: "/v1/dictate",
      headers: { authorization: `Bearer ${key.plaintext}`, "content-type": payload.contentType },
      payload: payload.body,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ text: "Recognized speech." });
    expect(whisper.requests).toMatchObject([{ model: "Systran/faster-whisper-small" }]);
    expect(s1mini.requests).toHaveLength(1);
    expect(gateway.repos.usage.list()).toMatchObject([
      { endpoint: "/v1/dictate", model: "Systran/faster-whisper-small", statusCode: 200 },
    ]);
  });

  it("falls back to raw whisper text when s1-mini is unavailable", async () => {
    whisper = await makeFakeWhisperServer();
    s1mini = await makeFakeS1MiniServer({ status: 500 });
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        WHISPER_BASE_URL: whisper.baseUrl,
        S1MINI_BASE_URL: s1mini.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("dictate-fallback");
    const key = createApiKey("dictate key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const payload = audioPayload();
    const res = await gateway.inject({
      method: "POST",
      url: "/v1/dictate",
      headers: { authorization: `Bearer ${key.plaintext}`, "content-type": payload.contentType },
      payload: payload.body,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ text: "recognized speech" });
  });

  it("rejects when key lacks stt scope", async () => {
    whisper = await makeFakeWhisperServer();
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        WHISPER_BASE_URL: whisper.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("dictate-no-scope");
    const key = createApiKey("tts key", ["tts"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const payload = audioPayload();
    const res = await gateway.inject({
      method: "POST",
      url: "/v1/dictate",
      headers: { authorization: `Bearer ${key.plaintext}`, "content-type": payload.contentType },
      payload: payload.body,
    });

    expect(res.statusCode).toBe(403);
  });

  it("rejects with 400 when no file part is provided", async () => {
    whisper = await makeFakeWhisperServer();
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        WHISPER_BASE_URL: whisper.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("dictate-no-file");
    const key = createApiKey("dictate key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const payload = multipartBody([{ name: "model", value: "Systran/faster-whisper-small" }]);
    const res = await gateway.inject({
      method: "POST",
      url: "/v1/dictate",
      headers: { authorization: `Bearer ${key.plaintext}`, "content-type": payload.contentType },
      payload: payload.body,
    });

    expect(res.statusCode).toBe(400);
  });

  it("returns 503 when speaches is not the active backend", async () => {
    whisper = await makeFakeWhisperServer();
    const fakeModelManager = {
      status: async () => ({ profile: "constrained_gpu" as const, active_backends: ["llama" as const], switching: false }),
      activate: async () => {},
    } as unknown as ModelManagerClient;
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        WHISPER_BASE_URL: whisper.baseUrl,
      }),
      modelManager: fakeModelManager,
    });
    const project = gateway.repos.projects.create("dictate-backend-inactive");
    const key = createApiKey("dictate key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const payload = audioPayload();
    const res = await gateway.inject({
      method: "POST",
      url: "/v1/dictate",
      headers: { authorization: `Bearer ${key.plaintext}`, "content-type": payload.contentType },
      payload: payload.body,
    });

    expect(res.statusCode).toBe(503);
    expect(whisper.requests).toEqual([]);
  });
});

describe("dictate clean-text route", () => {
  let gateway: Awaited<ReturnType<typeof buildApp>> | undefined;
  let s1mini: Awaited<ReturnType<typeof makeFakeS1MiniServer>> | undefined;

  afterEach(async () => {
    await gateway?.close();
    await s1mini?.app.close();
    gateway = undefined;
    s1mini = undefined;
  });

  it("returns s1-mini-cleaned text for a raw text body", async () => {
    s1mini = await makeFakeS1MiniServer({ reply: () => "Ship it Friday." });
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        S1MINI_BASE_URL: s1mini.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("dictate-clean");
    const key = createApiKey("dictate key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/dictate/clean",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { text: "ship it friday" },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ text: "Ship it Friday." });
    expect(s1mini.requests).toHaveLength(1);
    expect(gateway.repos.usage.list()).toMatchObject([
      { endpoint: "/v1/dictate/clean", model: "s1-mini", statusCode: 200 },
    ]);
  });

  it("returns an error when s1-mini is unavailable, no raw-text fallback", async () => {
    s1mini = await makeFakeS1MiniServer({ status: 500 });
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        S1MINI_BASE_URL: s1mini.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("dictate-clean-fail");
    const key = createApiKey("dictate key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/dictate/clean",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { text: "ship it friday" },
    });

    expect(res.statusCode).toBe(503);
    expect(gateway.repos.usage.list()).toMatchObject([
      { endpoint: "/v1/dictate/clean", model: "s1-mini", statusCode: 503 },
    ]);
  });

  it("rejects an empty text field", async () => {
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
      }),
    });
    const project = gateway.repos.projects.create("dictate-clean-empty");
    const key = createApiKey("dictate key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/dictate/clean",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { text: "" },
    });

    expect(res.statusCode).toBe(400);
  });

  it("rejects when key lacks stt scope", async () => {
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
      }),
    });
    const project = gateway.repos.projects.create("dictate-clean-no-scope");
    const key = createApiKey("tts key", ["tts"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/dictate/clean",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { text: "ship it friday" },
    });

    expect(res.statusCode).toBe(403);
  });
});
