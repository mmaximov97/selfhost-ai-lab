import { describe, it, expect, afterEach } from "vitest";
import { createDatabase, type SqliteDatabase } from "../src/db/database.js";
import { createRepositories } from "../src/db/repositories.js";

let db: SqliteDatabase | undefined;
afterEach(() => { db?.close(); db = undefined; });

describe("modelAliases.upsert backend param", () => {
  it("defaults backend to llama for back-compat", () => {
    db = createDatabase(":memory:");
    const repos = createRepositories(db);
    repos.modelAliases.upsert("local/agent", "Qwen.gguf", ["chat"]);
    expect(repos.modelAliases.find("local/agent")).toMatchObject({ backend: "llama" });
  });

  it("stores an explicit whisper backend", () => {
    db = createDatabase(":memory:");
    const repos = createRepositories(db);
    repos.modelAliases.upsert("local/whisper", "Systran/faster-whisper-large-v3", ["stt"], "whisper");
    expect(repos.modelAliases.find("local/whisper")).toMatchObject({
      backend: "whisper",
      backendModel: "Systran/faster-whisper-large-v3",
    });
  });
});
