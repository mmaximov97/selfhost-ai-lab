import { nanoid } from "nanoid";
import { z } from "zod";
import type { SqliteDatabase } from "./database.js";

const scopeSchema = z.enum(["chat", "stt", "tts", "voice_clone", "admin"]);
const scopesJsonSchema = z.array(scopeSchema);
const backendSchema = z.enum(["llama", "whisper", "piper"]);
const capabilitiesJsonSchema = z.array(z.string().min(1));
const jobStatusSchema = z.enum(["queued", "running", "succeeded", "failed", "cancelled"]);
const jobTypeSchema = z.enum([
  "chat.completion",
  "audio.transcription",
  "audio.speech",
  "voice.clone.speech",
]);

export type Scope = z.infer<typeof scopeSchema>;
export type Backend = z.infer<typeof backendSchema>;
export type JobStatus = z.infer<typeof jobStatusSchema>;
export type JobType = z.infer<typeof jobTypeSchema>;

export class RepositoryDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RepositoryDataError";
  }
}

export interface ProjectRecord {
  id: string;
  name: string;
  status: string;
  createdAt: string;
}

export interface ApiKeyRecord {
  id: string;
  projectId: string;
  name: string;
  prefix: string;
  keyHash: string;
  scopes: Scope[];
  rateLimitPerMinute: number;
  concurrencyLimit: number;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
}

export interface ModelAliasRecord {
  id: string;
  publicName: string;
  backend: Backend;
  backendModel: string;
  capabilities: string[];
  enabled: boolean;
  createdAt: string;
}

export interface LeaseEventInput {
  backend: string;
  workload: string;
  restarted: boolean;
  /** Ожидание GPU: сюда попадает поднятие или перезапуск контейнера. */
  acquireMs: number;
  /** Полезная работа под уже выданной арендой. */
  workMs: number;
  ok: boolean;
  jobId: string | null;
}

export interface UsageEventInput {
  projectId: string;
  apiKeyId: string;
  jobId?: string | null;
  endpoint: string;
  model?: string | null;
  inputTokens?: number | null;
  outputTokens?: number | null;
  audioSeconds?: number | null;
  inputCharacters?: number | null;
  durationMs: number;
  statusCode: number;
}

export interface JobRecord {
  id: string;
  projectId: string;
  type: JobType;
  status: JobStatus;
  request: unknown;
  result: unknown | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
}

export interface UsageEventRecord extends UsageEventInput {
  id: string;
  jobId: string | null;
  model: string | null;
  inputTokens: number | null;
  outputTokens: number | null;
  audioSeconds: number | null;
  inputCharacters: number | null;
  createdAt: string;
}

export interface VoiceProfileRecord {
  id: string;
  projectId: string;
  name: string;
  audioPath: string;
  durationSeconds: number;
  referenceText: string | null;
  createdAt: string;
}

type ProjectRow = {
  id: string;
  name: string;
  status: string;
  created_at: string;
};

type ApiKeyRow = {
  id: string;
  project_id: string;
  name: string;
  prefix: string;
  key_hash: string;
  scopes_json: string;
  rate_limit_per_minute: number;
  concurrency_limit: number;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
};

type ModelAliasRow = {
  id: string;
  public_name: string;
  backend: string;
  backend_model: string;
  capabilities_json: string;
  enabled: number;
  created_at: string;
};

type UsageEventRow = {
  id: string;
  project_id: string;
  api_key_id: string;
  job_id: string | null;
  endpoint: string;
  model: string | null;
  input_tokens: number | null;
  output_tokens: number | null;
  audio_seconds: number | null;
  input_characters: number | null;
  duration_ms: number;
  status_code: number;
  created_at: string;
};

type JobRow = {
  id: string;
  project_id: string;
  type: string;
  status: string;
  request_json: string;
  result_json: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  finished_at: string | null;
};

type VoiceProfileRow = {
  id: string;
  project_id: string;
  name: string;
  audio_path: string;
  duration_seconds: number;
  reference_text: string | null;
  created_at: string;
};

export function nowIso() {
  return new Date().toISOString();
}

function parseJsonColumn<T>(columnName: string, json: string, schema: z.ZodType<T>): T {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch (error) {
    throw new RepositoryDataError(`Invalid ${columnName}: ${(error as Error).message}`);
  }

  const result = schema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues.map((issue) => issue.message).join(", ");
    throw new RepositoryDataError(`Invalid ${columnName}: ${details}`);
  }

  return result.data;
}

function parseColumn<T>(columnName: string, value: unknown, schema: z.ZodType<T>): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    const details = result.error.issues.map((issue) => issue.message).join(", ");
    throw new RepositoryDataError(`Invalid ${columnName}: ${details}`);
  }

  return result.data;
}

function mapProject(row: ProjectRow): ProjectRecord {
  return {
    id: row.id,
    name: row.name,
    status: row.status,
    createdAt: row.created_at,
  };
}

function mapApiKey(row: ApiKeyRow): ApiKeyRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    prefix: row.prefix,
    keyHash: row.key_hash,
    scopes: parseJsonColumn("api_keys.scopes_json", row.scopes_json, scopesJsonSchema),
    rateLimitPerMinute: row.rate_limit_per_minute,
    concurrencyLimit: row.concurrency_limit,
    createdAt: row.created_at,
    lastUsedAt: row.last_used_at,
    revokedAt: row.revoked_at,
  };
}

function mapModelAlias(row: ModelAliasRow): ModelAliasRecord {
  return {
    id: row.id,
    publicName: row.public_name,
    backend: parseColumn("model_aliases.backend", row.backend, backendSchema),
    backendModel: row.backend_model,
    capabilities: parseJsonColumn(
      "model_aliases.capabilities_json",
      row.capabilities_json,
      capabilitiesJsonSchema,
    ),
    enabled: row.enabled === 1,
    createdAt: row.created_at,
  };
}

function mapUsageEvent(row: UsageEventRow): UsageEventRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    apiKeyId: row.api_key_id,
    jobId: row.job_id,
    endpoint: row.endpoint,
    model: row.model,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    audioSeconds: row.audio_seconds,
    inputCharacters: row.input_characters,
    durationMs: row.duration_ms,
    statusCode: row.status_code,
    createdAt: row.created_at,
  };
}

function mapVoiceProfile(row: VoiceProfileRow): VoiceProfileRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    name: row.name,
    audioPath: row.audio_path,
    durationSeconds: row.duration_seconds,
    referenceText: row.reference_text,
    createdAt: row.created_at,
  };
}

function mapJob(row: JobRow): JobRecord {
  return {
    id: row.id,
    projectId: row.project_id,
    type: parseColumn("jobs.type", row.type, jobTypeSchema),
    status: parseColumn("jobs.status", row.status, jobStatusSchema),
    request: parseJsonColumn("jobs.request_json", row.request_json, z.unknown()),
    result: row.result_json ? parseJsonColumn("jobs.result_json", row.result_json, z.unknown()) : null,
    error: row.error,
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  };
}

export function createRepositories(db: SqliteDatabase) {
  return {
    projects: {
      create(name: string): ProjectRecord {
        const record: ProjectRecord = {
          id: `prj_${nanoid(12)}`,
          name,
          status: "active",
          createdAt: nowIso(),
        };

        db.prepare(
          "INSERT INTO projects (id, name, status, created_at) VALUES (?, ?, ?, ?)",
        ).run(record.id, record.name, record.status, record.createdAt);

        return record;
      },
      findByName(name: string): ProjectRecord | null {
        const row = db
          .prepare("SELECT id, name, status, created_at FROM projects WHERE name = ?")
          .get(name) as ProjectRow | undefined;
        return row ? mapProject(row) : null;
      },
    },
    apiKeys: {
      create(input: {
        projectId: string;
        name: string;
        prefix: string;
        keyHash: string;
        scopes: Scope[];
        rateLimitPerMinute: number;
        concurrencyLimit: number;
      }): ApiKeyRecord {
        const record: ApiKeyRecord = {
          id: `key_${nanoid(12)}`,
          projectId: input.projectId,
          name: input.name,
          prefix: input.prefix,
          keyHash: input.keyHash,
          scopes: input.scopes,
          rateLimitPerMinute: input.rateLimitPerMinute,
          concurrencyLimit: input.concurrencyLimit,
          createdAt: nowIso(),
          lastUsedAt: null,
          revokedAt: null,
        };

        db.prepare(
          `
            INSERT INTO api_keys (
              id,
              project_id,
              name,
              prefix,
              key_hash,
              scopes_json,
              rate_limit_per_minute,
              concurrency_limit,
              created_at,
              last_used_at,
              revoked_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        ).run(
          record.id,
          record.projectId,
          record.name,
          record.prefix,
          record.keyHash,
          JSON.stringify(record.scopes),
          record.rateLimitPerMinute,
          record.concurrencyLimit,
          record.createdAt,
          record.lastUsedAt,
          record.revokedAt,
        );

        return record;
      },
      findByPrefix(prefix: string): ApiKeyRecord | null {
        const row = db
          .prepare(
            `
              SELECT
                id,
                project_id,
                name,
                prefix,
                key_hash,
                scopes_json,
                rate_limit_per_minute,
                concurrency_limit,
                created_at,
                last_used_at,
                revoked_at
              FROM api_keys
              WHERE prefix = ?
            `,
          )
          .get(prefix) as ApiKeyRow | undefined;

        return row ? mapApiKey(row) : null;
      },
      touch(id: string) {
        db.prepare("UPDATE api_keys SET last_used_at = ? WHERE id = ?").run(nowIso(), id);
      },
    },
    modelAliases: {
      upsert(publicName: string, backendModel: string, capabilities: string[], backend: Backend = "llama") {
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
            ON CONFLICT(public_name) DO UPDATE SET
              backend = excluded.backend,
              backend_model = excluded.backend_model,
              capabilities_json = excluded.capabilities_json,
              enabled = 1
          `,
        ).run(
          `mdl_${nanoid(12)}`,
          publicName,
          backend,
          backendModel,
          JSON.stringify(capabilities),
          nowIso(),
        );
      },
      list(): ModelAliasRecord[] {
        const rows = db
          .prepare(
            `
              SELECT
                id,
                public_name,
                backend,
                backend_model,
                capabilities_json,
                enabled,
                created_at
              FROM model_aliases
              WHERE enabled = 1
              ORDER BY public_name
            `,
          )
          .all() as ModelAliasRow[];

        return rows.map(mapModelAlias);
      },
      find(publicName: string): ModelAliasRecord | null {
        const row = db
          .prepare(
            `
              SELECT
                id,
                public_name,
                backend,
                backend_model,
                capabilities_json,
                enabled,
                created_at
              FROM model_aliases
              WHERE public_name = ? AND enabled = 1
            `,
          )
          .get(publicName) as ModelAliasRow | undefined;

        return row ? mapModelAlias(row) : null;
      },
    },
    jobs: {
      create(projectId: string, type: JobType, request: unknown): JobRecord {
        const record: JobRecord = {
          id: `job_${nanoid(12)}`,
          projectId,
          type,
          status: "queued",
          request,
          result: null,
          error: null,
          createdAt: nowIso(),
          startedAt: null,
          finishedAt: null,
        };

        db.prepare(
          `
            INSERT INTO jobs (
              id,
              project_id,
              type,
              status,
              request_json,
              result_json,
              error,
              created_at,
              started_at,
              finished_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        ).run(
          record.id,
          record.projectId,
          record.type,
          record.status,
          JSON.stringify(record.request),
          record.result,
          record.error,
          record.createdAt,
          record.startedAt,
          record.finishedAt,
        );

        return record;
      },
      find(id: string): JobRecord | null {
        const row = db
          .prepare(
            `
              SELECT
                id,
                project_id,
                type,
                status,
                request_json,
                result_json,
                error,
                created_at,
                started_at,
                finished_at
              FROM jobs
              WHERE id = ?
            `,
          )
          .get(id) as JobRow | undefined;

        return row ? mapJob(row) : null;
      },
      /**
       * `status <> 'cancelled'` matters here even more than on `markSucceeded`: this
       * is the single point where every attempt of every job type begins, including
       * retries. Without the guard, a job cancelled while it sat `running` between
       * backoff attempts (`recordFailedAttempt` deliberately leaves the row there —
       * the 2026-08-17 incident fix) would be flipped straight back to `running` by
       * the next attempt BullMQ runs, clearing `finished_at` and letting the job
       * finish for real — `succeeded`, after the user cancelled it. The same hole
       * opens on a stalled-job requeue after a worker restart, and on the queued
       * job whose `remove()` lost the race with the worker picking it up.
       *
       * Returns whether a row actually moved, so the processor can refuse to start
       * on a cancelled row instead of resurrecting it.
       */
      markRunning(id: string): boolean {
        const info = db.prepare(
          `
            UPDATE jobs
            SET status = 'running',
                started_at = ?,
                finished_at = NULL,
                error = NULL,
                result_json = NULL
            WHERE id = ? AND status <> 'cancelled'
          `,
        ).run(nowIso(), id);
        return info.changes > 0;
      },
      /**
       * `status <> 'cancelled'` matters: a cancellation can land (from the route,
       * a separate OS process) exactly as the worker's own attempt is finishing,
       * with no abort ever firing on this side. Without the guard this UPDATE would
       * still run and overwrite the cancelled row with a real result, making the
       * DB lie about the fact that the user cancelled the job.
       */
      markSucceeded(id: string, result: unknown) {
        db.prepare(
          `
            UPDATE jobs
            SET status = 'succeeded',
                result_json = ?,
                error = NULL,
                finished_at = ?
            WHERE id = ? AND status <> 'cancelled'
          `,
        ).run(JSON.stringify(result), nowIso(), id);
      },
      /**
       * `result` carries output a processor salvaged before failing — a transcript whose
       * later chunks died, say. The row still reads `failed`, because a truncated result
       * presented as success gets consumed as if it were whole; keeping it only spares the
       * caller from re-running an hour of GPU time to see what was already produced.
       *
       * `status <> 'cancelled'` for the same reason as `markSucceeded`: a cancellation can
       * land right as the worker's own attempt is finishing with an error, and overwriting
       * a cancelled row with "failed" would both lie to the user (they asked for this) and
       * page an operator — `src/monitor/db.ts` selects `status = 'failed'` for the outage
       * alert, so an unguarded write here turns a cancel button into a false page.
       */
      markFailed(id: string, error: string, result?: unknown) {
        db.prepare(
          `
            UPDATE jobs
            SET status = 'failed',
                error = ?,
                result_json = ?,
                finished_at = ?
            WHERE id = ? AND status <> 'cancelled'
          `,
        ).run(error, result === undefined ? null : JSON.stringify(result), nowIso(), id);
      },
      /**
       * Cancel a job that has not finished yet.
       *
       * The worker is a SEPARATE OS PROCESS writing the same SQLite file, so a
       * status read here can go stale before a caller acts on it — Node's
       * single-threadedness buys nothing against another process. The read of
       * the current status and the conditional write both happen inside one
       * `db.transaction`, which better-sqlite3 runs synchronously as a single
       * BEGIN/COMMIT: no `markRunning` from the worker can land between them.
       *
       * Returns whether a row actually moved, and the status observed the
       * instant before the move (or before the no-op). Callers MUST branch on
       * `previousStatus`, not on a `find()` read taken earlier — that read is
       * exactly the stale value this transaction exists to not trust. `error`
       * stays NULL: a cancellation is not a failure, and the consumer shows it
       * differently — the user asked for it.
       *
       * Run `.immediate()` rather than the default deferred form: a deferred
       * transaction takes only a SHARED lock for its opening SELECT, so the
       * worker's own write could slip into the gap before this transaction
       * escalates to RESERVED and collide with it (SQLITE_BUSY after the busy
       * timeout, not a wrong answer). `.immediate()` takes the write lock
       * up front, so the worker's write simply waits its turn instead.
       */
      markCancelled(id: string): { cancelled: boolean; previousStatus: JobStatus | null } {
        const cancel = db.transaction((jobId: string) => {
          const row = db.prepare("SELECT status FROM jobs WHERE id = ?").get(jobId) as
            | { status: JobStatus }
            | undefined;
          if (!row) return { cancelled: false, previousStatus: null };
          if (row.status !== "queued" && row.status !== "running") {
            return { cancelled: false, previousStatus: row.status };
          }

          db.prepare(
            `
              UPDATE jobs
              SET status = 'cancelled',
                  error = NULL,
                  finished_at = ?
              WHERE id = ?
            `,
          ).run(nowIso(), jobId);
          return { cancelled: true, previousStatus: row.status };
        });
        return cancel.immediate(id);
      },
      count(): number {
        const row = db.prepare("SELECT COUNT(*) AS count FROM jobs").get() as {
          count: number;
        };
        return row.count;
      },
    },
    leaseEvents: {
      create(input: LeaseEventInput) {
        db.prepare(
          `
            INSERT INTO lease_events (
              backend, workload, restarted, acquire_ms, work_ms, ok, job_id, created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `,
        ).run(
          input.backend,
          input.workload,
          input.restarted ? 1 : 0,
          Math.round(input.acquireMs),
          Math.round(input.workMs),
          input.ok ? 1 : 0,
          input.jobId,
          new Date().toISOString(),
        );
      },
    },

    usage: {
      create(input: UsageEventInput) {
        db.prepare(
          `
            INSERT INTO usage_events (
              id,
              project_id,
              api_key_id,
              job_id,
              endpoint,
              model,
              input_tokens,
              output_tokens,
              audio_seconds,
              input_characters,
              duration_ms,
              status_code,
              created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `,
        ).run(
          `use_${nanoid(12)}`,
          input.projectId,
          input.apiKeyId,
          input.jobId ?? null,
          input.endpoint,
          input.model ?? null,
          input.inputTokens ?? null,
          input.outputTokens ?? null,
          input.audioSeconds ?? null,
          input.inputCharacters ?? null,
          input.durationMs,
          input.statusCode,
          nowIso(),
        );
      },
      count(): number {
        const row = db.prepare("SELECT COUNT(*) AS count FROM usage_events").get() as {
          count: number;
        };
        return row.count;
      },
      list(): UsageEventRecord[] {
        const rows = db
          .prepare(
            `
              SELECT
                id,
                project_id,
                api_key_id,
                job_id,
                endpoint,
                model,
                input_tokens,
                output_tokens,
                audio_seconds,
                input_characters,
                duration_ms,
                status_code,
                created_at
              FROM usage_events
              ORDER BY rowid
            `,
          )
          .all() as UsageEventRow[];

        return rows.map(mapUsageEvent);
      },
    },
    voiceProfiles: {
      create(input: {
        projectId: string;
        name: string;
        audioPath: string;
        durationSeconds: number;
        referenceText: string | null;
      }): VoiceProfileRecord {
        const record: VoiceProfileRecord = {
          id: `vpc_${nanoid(12)}`,
          projectId: input.projectId,
          name: input.name,
          audioPath: input.audioPath,
          durationSeconds: input.durationSeconds,
          referenceText: input.referenceText,
          createdAt: nowIso(),
        };

        db.prepare(
          `
            INSERT INTO voice_profiles (
              id,
              project_id,
              name,
              audio_path,
              duration_seconds,
              reference_text,
              created_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `,
        ).run(
          record.id,
          record.projectId,
          record.name,
          record.audioPath,
          record.durationSeconds,
          record.referenceText,
          record.createdAt,
        );

        return record;
      },
      find(id: string): VoiceProfileRecord | null {
        const row = db
          .prepare(
            `
              SELECT
                id,
                project_id,
                name,
                audio_path,
                duration_seconds,
                reference_text,
                created_at
              FROM voice_profiles
              WHERE id = ?
            `,
          )
          .get(id) as VoiceProfileRow | undefined;

        return row ? mapVoiceProfile(row) : null;
      },
      setReferenceText(id: string, referenceText: string): void {
        db.prepare("UPDATE voice_profiles SET reference_text = ? WHERE id = ?").run(referenceText, id);
      },
      listByProject(projectId: string): VoiceProfileRecord[] {
        const rows = db
          .prepare(
            `
              SELECT
                id,
                project_id,
                name,
                audio_path,
                duration_seconds,
                reference_text,
                created_at
              FROM voice_profiles
              WHERE project_id = ?
              ORDER BY rowid
            `,
          )
          .all(projectId) as VoiceProfileRow[];

        return rows.map(mapVoiceProfile);
      },
      remove(id: string): void {
        db.prepare("DELETE FROM voice_profiles WHERE id = ?").run(id);
      },
    },
  };
}
