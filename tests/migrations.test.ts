import Database from "better-sqlite3";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createApiKey } from "../src/auth/api-keys.js";
import { createDatabase, loadSchemaSql } from "../src/db/database.js";

describe("rate limit migration (user_version gate)", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function seedLegacyDb(path: string) {
    // Simulate a pre-migration database: schema present, key stored with the
    // old never-enforced default of 60, user_version still 0.
    const raw = new Database(path);
    raw.exec(loadSchemaSql());
    raw.prepare(
      "INSERT INTO projects (id, name, status, created_at) VALUES (?, ?, ?, ?)",
    ).run("prj_legacy", "legacy", "active", new Date().toISOString());
    raw.prepare(
      `INSERT INTO api_keys (
         id, project_id, name, prefix, key_hash, scopes_json,
         rate_limit_per_minute, concurrency_limit, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      "key_legacy", "prj_legacy", "legacy key", "ailab_legacy1", "sha256:abc",
      JSON.stringify(["chat"]), 60, 2, new Date().toISOString(),
    );
    raw.close();
  }

  it("resets stored limits to 0 once and stamps user_version", () => {
    dir = mkdtempSync(join(tmpdir(), "ailab-migration-"));
    const path = join(dir, "test.db");
    seedLegacyDb(path);

    const db = createDatabase(path);
    const limit = db
      .prepare("SELECT rate_limit_per_minute AS rl FROM api_keys WHERE id = 'key_legacy'")
      .get() as { rl: number };
    expect(limit.rl).toBe(0);
    expect(db.pragma("user_version", { simple: true })).toBe(1);
    db.close();
  });

  it("does not clobber limits set after the migration", () => {
    dir = mkdtempSync(join(tmpdir(), "ailab-migration-"));
    const path = join(dir, "test.db");
    seedLegacyDb(path);

    const first = createDatabase(path);
    first.prepare("UPDATE api_keys SET rate_limit_per_minute = 30 WHERE id = 'key_legacy'").run();
    first.close();

    const second = createDatabase(path);
    const limit = second
      .prepare("SELECT rate_limit_per_minute AS rl FROM api_keys WHERE id = 'key_legacy'")
      .get() as { rl: number };
    expect(limit.rl).toBe(30);
    second.close();
  });
});

describe("new key defaults", () => {
  it("defaults rateLimitPerMinute to 0 (unlimited)", () => {
    const key = createApiKey("default key", ["chat"]);
    expect(key.record.rateLimitPerMinute).toBe(0);
    expect(key.record.concurrencyLimit).toBe(2);
  });
});
