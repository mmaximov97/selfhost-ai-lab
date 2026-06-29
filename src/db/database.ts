import Database from "better-sqlite3";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type SqliteDatabase = Database.Database;

function schemaPathCandidates(): string[] {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  return [join(moduleDir, "schema.sql"), join(process.cwd(), "src", "db", "schema.sql")];
}

export function loadSchemaSql(): string {
  for (const candidate of schemaPathCandidates()) {
    if (existsSync(candidate)) {
      return readFileSync(candidate, "utf8");
    }
  }

  throw new Error(`Unable to find schema.sql in: ${schemaPathCandidates().join(", ")}`);
}

export function createDatabase(path: string): SqliteDatabase {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }

  const db = new Database(path);
  db.pragma("foreign_keys = ON");
  db.exec(loadSchemaSql());
  applyMigrations(db);
  return db;
}

function applyMigrations(db: SqliteDatabase): void {
  // ALTER TABLE migrations — safe to run on every startup, each wrapped in try/catch
  const migrations = [
    "ALTER TABLE voice_profiles ADD COLUMN reference_text TEXT",
  ];
  for (const sql of migrations) {
    try {
      db.prepare(sql).run();
    } catch {
      // column already exists — ignore
    }
  }
}
