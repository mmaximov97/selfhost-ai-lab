import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createDatabase } from "../src/db/database.js";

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

    expect(tables).toEqual(["api_keys", "jobs", "model_aliases", "projects", "usage_events", "voice_profiles"]);

    db.close();
  });
});
