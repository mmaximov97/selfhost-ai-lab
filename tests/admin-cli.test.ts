import { afterEach, describe, expect, it } from "vitest";
import { createAdminProgram } from "../src/admin/cli.js";
import { createDatabase, type SqliteDatabase } from "../src/db/database.js";
import { createRepositories } from "../src/db/repositories.js";

type Repositories = ReturnType<typeof createRepositories>;

async function runAdminCommand(repos: Repositories, outputs: unknown[], args: string[]) {
  const program = createAdminProgram({
    withRepositories: async (callback) => callback(repos),
    writeJson: (value) => outputs.push(value),
  });
  program.exitOverride();
  await program.parseAsync(["node", "ai-lab-admin", ...args], { from: "node" });
}

describe("admin CLI", () => {
  let db: SqliteDatabase | undefined;

  afterEach(() => {
    db?.close();
    db = undefined;
  });

  it("prints help without initializing repositories", async () => {
    const outputs: string[] = [];
    const program = createAdminProgram({
      withRepositories: async () => {
        throw new Error("repositories should not be opened for help");
      },
      writeJson: () => {
        throw new Error("help should not write JSON");
      },
    });
    program.exitOverride();
    program.configureOutput({
      writeOut: (value) => outputs.push(value),
      writeErr: (value) => outputs.push(value),
    });

    await expect(
      program.parseAsync(["node", "ai-lab-admin", "--help"], { from: "node" }),
    ).rejects.toMatchObject({ code: "commander.helpDisplayed" });

    expect(outputs.join("")).toContain("Usage: ai-lab-admin");
  });

  it("idempotently creates or fetches projects", async () => {
    db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const outputs: unknown[] = [];

    await runAdminCommand(repos, outputs, ["create-project", "cli-project"]);
    await runAdminCommand(repos, outputs, ["create-project", "cli-project"]);

    expect(outputs).toHaveLength(2);
    expect(outputs[1]).toEqual(outputs[0]);
    expect(repos.projects.findByName("cli-project")).toMatchObject(outputs[0] as object);
  });

  it("creates API keys with default service scopes and stores only hashes", async () => {
    db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const outputs: unknown[] = [];

    await runAdminCommand(repos, outputs, ["create-key", "cli-project", "default key"]);

    expect(outputs).toHaveLength(1);
    expect(outputs[0]).toMatchObject({
      apiKey: expect.stringMatching(/^ailab_/),
      record: {
        id: expect.stringMatching(/^key_/),
        prefix: expect.stringMatching(/^ailab_[0-9A-Za-z]{8}$/),
        scopes: ["chat", "stt", "tts"],
      },
    });

    const output = outputs[0] as { apiKey: string; record: { prefix: string } };
    const stored = repos.apiKeys.findByPrefix(output.record.prefix);
    expect(stored?.keyHash).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(JSON.stringify(stored)).not.toContain(output.apiKey);
  });

  it("honors custom scopes and rejects invalid scopes", async () => {
    db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const outputs: unknown[] = [];

    await runAdminCommand(repos, outputs, [
      "create-key",
      "cli-project",
      "voice key",
      "--scopes",
      "tts,voice_clone,tts",
    ]);

    expect(outputs[0]).toMatchObject({
      record: {
        scopes: ["tts", "voice_clone"],
      },
    });
    await expect(
      runAdminCommand(repos, outputs, ["create-key", "cli-project", "bad key", "--scopes", "root"]),
    ).rejects.toThrow("Invalid scope(s): root");
  });

  it("upserts model aliases with explicit capabilities", async () => {
    db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const outputs: unknown[] = [];

    await runAdminCommand(repos, outputs, [
      "upsert-model-alias",
      "local/agent",
      "Qwen2.5-Coder-7B-Instruct-Q4_K_M.gguf",
      "--capabilities",
      "chat,tools,json_schema",
    ]);
    await runAdminCommand(repos, outputs, [
      "upsert-model-alias",
      "local/agent",
      "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf",
      "--capabilities",
      "chat",
    ]);

    expect(outputs).toHaveLength(2);
    expect(outputs[1]).toMatchObject({
      publicName: "local/agent",
      backend: "llama",
      backendModel: "Qwen2.5-Coder-14B-Instruct-Q4_K_M.gguf",
      capabilities: ["chat"],
      enabled: true,
    });
    expect(repos.modelAliases.list()).toHaveLength(1);
    expect(repos.modelAliases.find("local/agent")).toMatchObject(outputs[1] as object);

    await expect(
      runAdminCommand(repos, outputs, [
        "upsert-model-alias",
        "local/bad",
        "model.gguf",
        "--backend",
        "openai",
      ]),
    ).rejects.toThrow("Invalid backend: openai");
  });

  it("upserts a whisper-backend STT alias", async () => {
    db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const outputs: unknown[] = [];

    await runAdminCommand(repos, outputs, [
      "upsert-model-alias",
      "local/whisper",
      "Systran/faster-whisper-large-v3",
      "--backend",
      "whisper",
      "--capabilities",
      "stt",
    ]);

    expect(outputs[0]).toMatchObject({
      publicName: "local/whisper",
      backend: "whisper",
      backendModel: "Systran/faster-whisper-large-v3",
      capabilities: ["stt"],
    });
  });

  it("creates keys with an explicit rate limit", async () => {
    db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const outputs: unknown[] = [];

    await runAdminCommand(repos, outputs, [
      "create-key", "cli-project", "limited key", "--rate-limit", "120",
    ]);

    expect(outputs[0]).toMatchObject({ record: { rateLimitPerMinute: 120 } });
    const output = outputs[0] as { record: { prefix: string } };
    expect(repos.apiKeys.findByPrefix(output.record.prefix)?.rateLimitPerMinute).toBe(120);
  });

  it("defaults keys to unlimited and rejects negative limits", async () => {
    db = createDatabase(":memory:");
    const repos = createRepositories(db);
    const outputs: unknown[] = [];

    await runAdminCommand(repos, outputs, ["create-key", "cli-project", "default key"]);
    expect(outputs[0]).toMatchObject({ record: { rateLimitPerMinute: 0 } });

    await expect(
      runAdminCommand(repos, outputs, [
        "create-key", "cli-project", "bad key", "--rate-limit", "-5",
      ]),
    ).rejects.toThrow("Invalid --rate-limit");
  });
});
