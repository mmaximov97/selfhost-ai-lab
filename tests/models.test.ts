import { afterEach, describe, expect, it } from "vitest";
import { createApiKey } from "../src/auth/api-keys.js";
import type { ModelAliasRecord } from "../src/db/repositories.js";
import { requireModelCapability } from "../src/models/model-registry.js";
import { makeTestApp } from "./helpers/test-app.js";

describe("/v1/models", () => {
  let app: Awaited<ReturnType<typeof makeTestApp>> | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("requires API key auth", async () => {
    app = await makeTestApp();

    const res = await app.inject({
      method: "GET",
      url: "/v1/models",
    });

    expect(res.statusCode).toBe(401);
    expect(res.json()).toMatchObject({
      error: {
        code: "unauthorized",
      },
    });
  });

  it("lists enabled model aliases for authenticated callers", async () => {
    app = await makeTestApp();
    const project = app.repos.projects.create("model-test");
    const created = createApiKey("model key", ["chat"]);
    app.repos.apiKeys.create({ projectId: project.id, ...created.record });
    app.repos.modelAliases.upsert("local/agent", "Qwen2.5-Coder-7B-Instruct-Q4_K_M.gguf", [
      "chat",
      "tools",
      "json_schema",
    ]);

    const res = await app.inject({
      method: "GET",
      url: "/v1/models",
      headers: { authorization: `Bearer ${created.plaintext}` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({
      object: "list",
      data: [
        {
          id: "local/agent",
          created: expect.any(Number),
          object: "model",
          owned_by: "ai-lab",
        },
      ],
    });
  });
});

describe("model registry", () => {
  it("returns models that support the required capability", () => {
    const model: ModelAliasRecord = {
      id: "mdl_test",
      publicName: "local/agent",
      backend: "llama",
      backendModel: "agent.gguf",
      capabilities: ["chat", "tools"],
      enabled: true,
      createdAt: new Date().toISOString(),
    };

    expect(requireModelCapability(model, "chat")).toBe(model);
  });

  it("rejects missing models and unsupported capabilities", () => {
    expect(() => requireModelCapability(null, "chat")).toThrow("Unknown model");
    expect(() =>
      requireModelCapability(
        {
          id: "mdl_test",
          publicName: "local/stt",
          backend: "whisper",
          backendModel: "small.bin",
          capabilities: ["stt"],
          enabled: true,
          createdAt: new Date().toISOString(),
        },
        "chat",
      ),
    ).toThrow("Model does not support capability: chat");
  });
});
