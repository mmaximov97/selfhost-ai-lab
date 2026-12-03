PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  name TEXT NOT NULL,
  prefix TEXT NOT NULL UNIQUE,
  key_hash TEXT NOT NULL,
  scopes_json TEXT NOT NULL,
  rate_limit_per_minute INTEGER NOT NULL,
  concurrency_limit INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT,
  revoked_at TEXT
);

CREATE TABLE IF NOT EXISTS model_aliases (
  id TEXT PRIMARY KEY,
  public_name TEXT NOT NULL UNIQUE,
  backend TEXT NOT NULL,
  backend_model TEXT NOT NULL,
  capabilities_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  type TEXT NOT NULL,
  status TEXT NOT NULL,
  request_json TEXT NOT NULL,
  result_json TEXT,
  error TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT
);

CREATE TABLE IF NOT EXISTS usage_events (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id),
  api_key_id TEXT NOT NULL REFERENCES api_keys(id),
  job_id TEXT,
  endpoint TEXT NOT NULL,
  model TEXT,
  input_tokens INTEGER,
  output_tokens INTEGER,
  audio_seconds REAL,
  input_characters INTEGER,
  duration_ms INTEGER NOT NULL,
  status_code INTEGER NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS voice_profiles (
  id               TEXT PRIMARY KEY,
  project_id       TEXT NOT NULL REFERENCES projects(id),
  name             TEXT NOT NULL,
  audio_path       TEXT NOT NULL,
  duration_seconds REAL NOT NULL,
  reference_text   TEXT,
  created_at       TEXT NOT NULL
);

-- Одна строка на каждый захват GPU через withLease.
-- acquire_ms и work_ms держатся раздельно намеренно: слитые в одну длительность,
-- они больше не отвечают на вопрос «задача была медленной из-за модели или из-за
-- ожидания бэкенда», а именно он и заставил завести этот учёт.
CREATE TABLE IF NOT EXISTS lease_events (
  -- Без AUTOINCREMENT: он заводит служебную sqlite_sequence и ничего не даёт —
  -- переиспользование id нам безразлично, а INTEGER PRIMARY KEY и так растёт.
  id INTEGER PRIMARY KEY,
  backend TEXT NOT NULL,
  workload TEXT NOT NULL,
  restarted INTEGER NOT NULL,
  acquire_ms INTEGER NOT NULL,
  work_ms INTEGER NOT NULL,
  ok INTEGER NOT NULL,
  job_id TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_lease_events_created_at ON lease_events(created_at);
