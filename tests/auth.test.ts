import { afterEach, describe, expect, it } from "vitest";
import { createApiKey, apiKeyPrefix, verifyApiKey } from "../src/auth/api-keys.js";
import { requireAuthenticated, requireScope } from "../src/auth/auth-plugin.js";
import { createDatabase } from "../src/db/database.js";
import { createRepositories } from "../src/db/repositories.js";
import { makeTestApp } from "./helpers/test-app.js";

describe("api key helpers", () => {
  it("creates one-time plaintext API keys with storable hashes and prefixes", () => {
    const key = createApiKey("telegram dev", ["chat", "stt"], {
      rateLimitPerMinute: 120,
      concurrencyLimit: 4,
    });

    expect(key.plaintext).toMatch(/^ailab_[A-Za-z0-9_-]+_[A-Za-z0-9_-]+$/);
    expect(key.record).toMatchObject({
      name: "telegram dev",
      prefix: key.plaintext.split("_").slice(0, 2).join("_"),
      keyHash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      scopes: ["chat", "stt"],
      rateLimitPerMinute: 120,
      concurrencyLimit: 4,
    });
    expect(key.record.keyHash).not.toContain(key.plaintext);
  });

  it("verifies API keys without accepting modified plaintext", () => {
    const key = createApiKey("telegram dev", ["chat"]);

    expect(verifyApiKey(key.plaintext, key.record.keyHash)).toBe(true);
    expect(verifyApiKey(`${key.plaintext}x`, key.record.keyHash)).toBe(false);
  });

  it("extracts only valid API key prefixes", () => {
    expect(apiKeyPrefix("ailab_abcdefgh_secret")).toBe("ailab_abcdefgh");
    expect(apiKeyPrefix("ailab_missing-secret")).toBe("");
    expect(apiKeyPrefix("wrong_abcdefgh_secret")).toBe("");
    expect(apiKeyPrefix("")).toBe("");
  });
});

describe("app auth", () => {
  let app: Awaited<ReturnType<typeof makeTestApp>> | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("leaves health routes unauthenticated", async () => {
    app = await makeTestApp();

    const res = await app.inject({ method: "GET", url: "/healthz" });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it("returns unauthorized before not-found when bearer auth is missing", async () => {
    app = await makeTestApp();

    const res = await app.inject({ method: "GET", url: "/missing" });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({
      error: {
        code: "unauthorized",
      },
    });
  });

  it("rejects invalid bearer keys", async () => {
    app = await makeTestApp();

    const res = await app.inject({
      method: "GET",
      url: "/missing",
      headers: { authorization: "Bearer ailab_invalid_secret" },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({
      error: {
        code: "unauthorized",
      },
    });
  });

  it("rejects revoked bearer keys", async () => {
    app = await makeTestApp();
    const project = app.repos.projects.create("revoked-key-project");
    const key = createApiKey("revoked key", ["chat"]);
    const stored = app.repos.apiKeys.create({
      projectId: project.id,
      ...key.record,
    });
    app.db.prepare("UPDATE api_keys SET revoked_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      stored.id,
    );

    const res = await app.inject({
      method: "GET",
      url: "/missing",
      headers: { authorization: `Bearer ${key.plaintext}` },
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({
      error: {
        code: "unauthorized",
      },
    });
  });

  it("allows valid keys through to route handling and touches lastUsedAt", async () => {
    app = await makeTestApp();
    const project = app.repos.projects.create("valid-key-project");
    const key = createApiKey("valid key", ["chat"]);
    const stored = app.repos.apiKeys.create({
      projectId: project.id,
      ...key.record,
    });

    const res = await app.inject({
      method: "GET",
      url: "/missing",
      headers: { authorization: `Bearer ${key.plaintext}` },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      error: {
        code: "route_not_found",
      },
    });
    expect(app.repos.apiKeys.findByPrefix(stored.prefix)?.lastUsedAt).toEqual(expect.any(String));
  });

  it("lets admin scoped keys satisfy route scope checks", async () => {
    app = await makeTestApp();
    app.get("/scope-check", async (request) => {
      const record = requireScope(request, "chat");
      return { apiKeyId: record.id };
    });
    const project = app.repos.projects.create("admin-scope-project");
    const key = createApiKey("admin key", ["admin"]);
    const stored = app.repos.apiKeys.create({
      projectId: project.id,
      ...key.record,
    });

    const res = await app.inject({
      method: "GET",
      url: "/scope-check",
      headers: { authorization: `Bearer ${key.plaintext}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ apiKeyId: stored.id });
  });

  it("denies keys missing a required route scope", async () => {
    app = await makeTestApp();
    app.get("/scope-check", async (request) => {
      requireScope(request, "chat");
      return { ok: true };
    });
    const project = app.repos.projects.create("missing-scope-project");
    const key = createApiKey("stt key", ["stt"]);
    app.repos.apiKeys.create({
      projectId: project.id,
      ...key.record,
    });

    const res = await app.inject({
      method: "GET",
      url: "/scope-check",
      headers: { authorization: `Bearer ${key.plaintext}` },
    });

    expect(res.statusCode).toBe(403);
    expect(res.json()).toMatchObject({
      error: {
        code: "forbidden",
      },
    });
  });

  it("returns the authenticated key record inside route handlers", async () => {
    app = await makeTestApp();
    app.get("/authenticated", async (request) => {
      const record = requireAuthenticated(request);
      return { apiKeyId: record.id };
    });
    const project = app.repos.projects.create("authenticated-project");
    const key = createApiKey("chat key", ["chat"]);
    const stored = app.repos.apiKeys.create({
      projectId: project.id,
      ...key.record,
    });

    const res = await app.inject({
      method: "GET",
      url: "/authenticated",
      headers: { authorization: `Bearer ${key.plaintext}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ apiKeyId: stored.id });
  });
});

describe("repositories", () => {
  it("creates projects and stores API key records without plaintext key material", () => {
    const db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const plainSecret = "ailab_plain-secret";

    const project = repos.projects.create("demo-app");
    const key = repos.apiKeys.create({
      projectId: project.id,
      name: "demo dev",
      prefix: "ailab_test",
      keyHash: "sha256:abc",
      scopes: ["chat", "stt", "tts"],
      rateLimitPerMinute: 60,
      concurrencyLimit: 2,
    });

    const found = repos.apiKeys.findByPrefix("ailab_test");
    expect(found?.id).toBe(key.id);
    expect(found?.projectId).toBe(project.id);
    expect(found?.scopes).toEqual(["chat", "stt", "tts"]);
    expect(Object.keys(found ?? {})).not.toContain("plaintext");
    expect(Object.keys(found ?? {})).not.toContain("secret");
    expect(JSON.stringify(found)).not.toContain(plainSecret);

    db.close();
  });

  it("rejects invalid scope JSON from storage", () => {
    const db = createDatabase(":memory:");
    const repos = createRepositories(db);

    const project = repos.projects.create("invalid-scope");
    repos.apiKeys.create({
      projectId: project.id,
      name: "bad key",
      prefix: "ailab_bad_scope",
      keyHash: "sha256:bad",
      scopes: ["chat"],
      rateLimitPerMinute: 60,
      concurrencyLimit: 2,
    });
    db.prepare("UPDATE api_keys SET scopes_json = ? WHERE prefix = ?").run(
      JSON.stringify(["chat", "root"]),
      "ailab_bad_scope",
    );

    expect(() => repos.apiKeys.findByPrefix("ailab_bad_scope")).toThrow(
      /Invalid api_keys\.scopes_json/,
    );

    db.close();
  });

  it("upserts model aliases and counts usage events", () => {
    const db = createDatabase(":memory:");
    const repos = createRepositories(db);

    const project = repos.projects.create("alias-test");
    const apiKey = repos.apiKeys.create({
      projectId: project.id,
      name: "alias key",
      prefix: "ailab_alias",
      keyHash: "sha256:def",
      scopes: ["chat", "admin"],
      rateLimitPerMinute: 120,
      concurrencyLimit: 4,
    });

    repos.modelAliases.upsert("local/agent", "Qwen2.5-Coder-7B-Instruct-Q4_K_M.gguf", ["chat", "tools", "json_schema"]);
    repos.modelAliases.upsert("local/agent", "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf", ["chat"]);

    expect(repos.modelAliases.find("local/agent")).toEqual({
      id: expect.any(String),
      publicName: "local/agent",
      backend: "llama",
      backendModel: "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf",
      capabilities: ["chat"],
      enabled: true,
      createdAt: expect.any(String),
    });

    expect(repos.modelAliases.list()).toEqual([
      {
        id: expect.any(String),
        publicName: "local/agent",
        backend: "llama",
        backendModel: "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf",
        capabilities: ["chat"],
        enabled: true,
        createdAt: expect.any(String),
      },
    ]);

    repos.usage.create({
      projectId: project.id,
      apiKeyId: apiKey.id,
      endpoint: "/v1/chat/completions",
      model: "local/agent",
      inputTokens: 11,
      outputTokens: 7,
      durationMs: 120,
      statusCode: 200,
    });
    repos.usage.create({
      projectId: project.id,
      apiKeyId: apiKey.id,
      endpoint: "/v1/chat/completions",
      model: "local/agent",
      durationMs: 44,
      statusCode: 503,
    });

    expect(repos.usage.count()).toBe(2);
    expect(repos.usage.list()).toMatchObject([
      {
        projectId: project.id,
        apiKeyId: apiKey.id,
        endpoint: "/v1/chat/completions",
        model: "local/agent",
        inputTokens: 11,
        outputTokens: 7,
        audioSeconds: null,
        inputCharacters: null,
        durationMs: 120,
        statusCode: 200,
      },
      {
        projectId: project.id,
        apiKeyId: apiKey.id,
        endpoint: "/v1/chat/completions",
        model: "local/agent",
        inputTokens: null,
        outputTokens: null,
        audioSeconds: null,
        inputCharacters: null,
        durationMs: 44,
        statusCode: 503,
      },
    ]);

    db.close();
  });

  it("maps stored model alias backend values and validates capabilities", () => {
    const db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const createdAt = new Date().toISOString();

    db.prepare(
      `
        INSERT INTO model_aliases (
          id,
          public_name,
          backend,
          backend_model,
          capabilities_json,
          enabled,
          created_at
        ) VALUES (?, ?, ?, ?, ?, 1, ?)
      `,
    ).run("mdl_whisper", "local/stt", "whisper", "ggml-small.bin", JSON.stringify(["stt"]), createdAt);

    expect(repos.modelAliases.find("local/stt")).toEqual({
      id: "mdl_whisper",
      publicName: "local/stt",
      backend: "whisper",
      backendModel: "ggml-small.bin",
      capabilities: ["stt"],
      enabled: true,
      createdAt,
    });

    db.prepare("UPDATE model_aliases SET capabilities_json = ? WHERE public_name = ?").run(
      JSON.stringify(["stt", 42]),
      "local/stt",
    );

    expect(() => repos.modelAliases.find("local/stt")).toThrow(
      /Invalid model_aliases\.capabilities_json/,
    );

    db.close();
  });
});
