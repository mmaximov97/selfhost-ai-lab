# Public Release Hardening Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce per-key rate limiting, add a CI workflow, and prepare the new public repo `mmaximov97/selfhost-ai-lab`.

**Architecture:** A small in-memory fixed-window rate limiter module is wired into the existing auth plugin's `onRequest` hook; a `PRAGMA user_version`-gated migration resets the never-enforced default limit to 0 (unlimited). CI is a plain GitHub Actions workflow. Repo prep is doc edits plus a private `gh repo create` + push.

**Tech Stack:** TypeScript, Fastify, better-sqlite3, Commander, Vitest, GitHub Actions.

**Spec:** `docs/2026-07-07-public-release-hardening-design.md`

## Global Constraints

- Branch: all work lands on `public-release` in this repo.
- `rate_limit_per_minute = 0` means **unlimited** everywhere (code, CLI, docs).
- Default for new keys is 0 (was 60). `concurrency_limit` stays unenforced ("reserved").
- Public repo URL: `github.com/mmaximov97/selfhost-ai-lab`. Product name stays "AI Lab", key prefix stays `ailab_`.
- Never add Co-Authored-By lines to commits.
- Test commands: `npx vitest run tests/<file>.test.ts` for one file, `npm test` for all, `npm run lint` for type-check.

---

### Task 1: Rate limiter module

**Files:**
- Create: `src/auth/rate-limiter.ts`
- Test: `tests/rate-limiter.test.ts`

**Interfaces:**
- Consumes: nothing (leaf module).
- Produces: `createRateLimiter(now?: () => number): RateLimiter` where `RateLimiter.check(keyId: string, limitPerMinute: number): RateLimitVerdict` and `RateLimitVerdict = { allowed: boolean; retryAfterSeconds: number }`. Task 3 calls `check()` from the auth plugin.

- [ ] **Step 1: Write the failing test**

Create `tests/rate-limiter.test.ts`:

```typescript
import { describe, expect, it } from "vitest";
import { createRateLimiter } from "../src/auth/rate-limiter.js";

describe("rate limiter", () => {
  it("allows requests up to the limit and rejects the next one", () => {
    const limiter = createRateLimiter(() => 0);

    expect(limiter.check("key_a", 2)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.check("key_a", 2)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.check("key_a", 2)).toMatchObject({ allowed: false });
  });

  it("treats limit 0 as unlimited", () => {
    const limiter = createRateLimiter(() => 0);

    for (let i = 0; i < 500; i += 1) {
      expect(limiter.check("key_a", 0).allowed).toBe(true);
    }
  });

  it("reports seconds remaining in the window as retryAfterSeconds", () => {
    // 15s into the current minute window
    const limiter = createRateLimiter(() => 15_000);

    limiter.check("key_a", 1);
    expect(limiter.check("key_a", 1)).toEqual({ allowed: false, retryAfterSeconds: 45 });
  });

  it("resets the counter when the window rolls over", () => {
    let nowMs = 0;
    const limiter = createRateLimiter(() => nowMs);

    limiter.check("key_a", 1);
    expect(limiter.check("key_a", 1).allowed).toBe(false);

    nowMs = 60_000; // next minute window
    expect(limiter.check("key_a", 1).allowed).toBe(true);
  });

  it("tracks keys independently", () => {
    const limiter = createRateLimiter(() => 0);

    limiter.check("key_a", 1);
    expect(limiter.check("key_a", 1).allowed).toBe(false);
    expect(limiter.check("key_b", 1).allowed).toBe(true);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/rate-limiter.test.ts`
Expected: FAIL — cannot resolve `../src/auth/rate-limiter.js`.

- [ ] **Step 3: Write the implementation**

Create `src/auth/rate-limiter.ts`:

```typescript
const WINDOW_MS = 60_000;

export interface RateLimitVerdict {
  allowed: boolean;
  retryAfterSeconds: number;
}

interface WindowEntry {
  window: number;
  count: number;
}

export function createRateLimiter(now: () => number = Date.now) {
  const counters = new Map<string, WindowEntry>();

  return {
    check(keyId: string, limitPerMinute: number): RateLimitVerdict {
      if (limitPerMinute <= 0) {
        return { allowed: true, retryAfterSeconds: 0 };
      }

      const nowMs = now();
      const window = Math.floor(nowMs / WINDOW_MS);
      const entry = counters.get(keyId);
      const count = entry && entry.window === window ? entry.count + 1 : 1;
      counters.set(keyId, { window, count });

      if (count <= limitPerMinute) {
        return { allowed: true, retryAfterSeconds: 0 };
      }

      const retryAfterSeconds = Math.max(1, Math.ceil(((window + 1) * WINDOW_MS - nowMs) / 1000));
      return { allowed: false, retryAfterSeconds };
    },
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/rate-limiter.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 5: Commit**

```bash
git add src/auth/rate-limiter.ts tests/rate-limiter.test.ts
git commit -m "feat(auth): in-memory fixed-window rate limiter"
```

---

### Task 2: ApiError response headers

**Files:**
- Modify: `src/errors.ts:18-37`
- Test: `tests/errors.test.ts` (create)

**Interfaces:**
- Consumes: existing `ApiError` / `sendApiError` from `src/errors.ts`.
- Produces: `ApiError` gains an optional 5th constructor arg `headers?: Record<string, string>`; `sendApiError` applies them to the reply. Task 3 uses this to send `Retry-After`.

- [ ] **Step 1: Write the failing test**

Create `tests/errors.test.ts`:

```typescript
import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError, errorHandler } from "../src/errors.js";

describe("ApiError headers", () => {
  let app: ReturnType<typeof Fastify> | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("applies ApiError headers to the reply", async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    app.get("/boom", async () => {
      throw new ApiError("Rate limit exceeded", 429, "rate_limited", "rate_limit_error", {
        "retry-after": "42",
      });
    });

    const res = await app.inject({ method: "GET", url: "/boom" });

    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("42");
    expect(res.json()).toMatchObject({
      error: { code: "rate_limited", type: "rate_limit_error" },
    });
  });

  it("sends errors without headers unchanged", async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    app.get("/boom", async () => {
      throw new ApiError("Nope", 403, "forbidden");
    });

    const res = await app.inject({ method: "GET", url: "/boom" });

    expect(res.statusCode).toBe(403);
    expect(res.headers["retry-after"]).toBeUndefined();
    expect(res.json()).toMatchObject({ error: { code: "forbidden" } });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/errors.test.ts`
Expected: FAIL — first test gets no `retry-after` header (constructor ignores the extra arg; TypeScript build may also error on arity).

- [ ] **Step 3: Extend ApiError and sendApiError**

In `src/errors.ts`, replace the `ApiError` class and `sendApiError`:

```typescript
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: ErrorCode,
    public readonly type = "invalid_request_error",
    public readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

export function sendApiError(reply: FastifyReply, err: ApiError) {
  if (err.headers) {
    reply.headers(err.headers);
  }
  return reply.status(err.statusCode).send({
    error: {
      message: err.message,
      type: err.type,
      code: err.code,
    },
  });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/errors.test.ts`
Expected: PASS (2 tests).

- [ ] **Step 5: Commit**

```bash
git add src/errors.ts tests/errors.test.ts
git commit -m "feat(errors): optional response headers on ApiError"
```

---

### Task 3: Enforce the limit in the auth plugin

**Files:**
- Modify: `src/auth/auth-plugin.ts`
- Test: `tests/rate-limit-enforcement.test.ts` (create)

**Interfaces:**
- Consumes: `createRateLimiter()` from Task 1; `ApiError(message, 429, "rate_limited", "rate_limit_error", headers)` from Task 2; `record.rateLimitPerMinute` already on `ApiKeyRecord`.
- Produces: any authenticated request over its key's limit gets HTTP 429, body `error.code = "rate_limited"`, header `Retry-After`. No new exports.

- [ ] **Step 1: Write the failing test**

Create `tests/rate-limit-enforcement.test.ts`. Fake only `Date` (not timers — `app.inject` needs real timers) so the test never straddles a real minute boundary:

```typescript
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiKey } from "../src/auth/api-keys.js";
import { makeTestApp } from "./helpers/test-app.js";

describe("rate limit enforcement", () => {
  let app: Awaited<ReturnType<typeof makeTestApp>> | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app?.close();
    app = undefined;
  });

  async function makeKey(appInstance: NonNullable<typeof app>, rateLimitPerMinute: number) {
    const project = appInstance.repos.projects.create(`rl-project-${rateLimitPerMinute}-${Math.random()}`);
    const key = createApiKey("rl key", ["chat"], { rateLimitPerMinute });
    appInstance.repos.apiKeys.create({ projectId: project.id, ...key.record });
    return key.plaintext;
  }

  function hit(appInstance: NonNullable<typeof app>, plaintext: string) {
    return appInstance.inject({
      method: "GET",
      url: "/missing",
      headers: { authorization: `Bearer ${plaintext}` },
    });
  }

  it("returns 429 with Retry-After once the per-minute limit is exceeded", async () => {
    app = await makeTestApp();
    const plaintext = await makeKey(app, 2);

    expect((await hit(app, plaintext)).statusCode).toBe(404);
    expect((await hit(app, plaintext)).statusCode).toBe(404);

    const limited = await hit(app, plaintext);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({
      error: { code: "rate_limited", type: "rate_limit_error" },
    });
    const retryAfter = Number(limited.headers["retry-after"]);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
  });

  it("does not limit keys with rateLimitPerMinute = 0", async () => {
    app = await makeTestApp();
    const plaintext = await makeKey(app, 0);

    for (let i = 0; i < 100; i += 1) {
      expect((await hit(app, plaintext)).statusCode).toBe(404);
    }
  });

  it("allows requests again after the window rolls over", async () => {
    app = await makeTestApp();
    const plaintext = await makeKey(app, 1);

    expect((await hit(app, plaintext)).statusCode).toBe(404);
    expect((await hit(app, plaintext)).statusCode).toBe(429);

    vi.setSystemTime(new Date("2026-01-01T00:01:00.000Z"));
    expect((await hit(app, plaintext)).statusCode).toBe(404);
  });

  it("tracks limits per key", async () => {
    app = await makeTestApp();
    const first = await makeKey(app, 1);
    const second = await makeKey(app, 1);

    expect((await hit(app, first)).statusCode).toBe(404);
    expect((await hit(app, first)).statusCode).toBe(429);
    expect((await hit(app, second)).statusCode).toBe(404);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/rate-limit-enforcement.test.ts`
Expected: FAIL — requests over the limit still return 404 (nothing enforces yet). The `0` and per-key tests may pass; the 429 assertions must fail.

- [ ] **Step 3: Wire the limiter into the onRequest hook**

In `src/auth/auth-plugin.ts`, add the import and modify `authPluginImpl`:

```typescript
import { createRateLimiter } from "./rate-limiter.js";
```

```typescript
const authPluginImpl: FastifyPluginAsync = async (app) => {
  const rateLimiter = createRateLimiter();

  app.addHook("onRequest", async (request) => {
    if (isPublicPath(requestPath(request.url))) {
      return;
    }

    const plaintext = bearerToken(request.headers.authorization);
    const prefix = apiKeyPrefix(plaintext);
    if (!prefix) {
      throw unauthorized();
    }

    const record = app.repos.apiKeys.findByPrefix(prefix);
    if (!record || record.revokedAt || !verifyApiKey(plaintext, record.keyHash)) {
      throw unauthorized();
    }

    const verdict = rateLimiter.check(record.id, record.rateLimitPerMinute);
    if (!verdict.allowed) {
      throw new ApiError(
        "Rate limit exceeded for this API key",
        429,
        "rate_limited",
        "rate_limit_error",
        { "retry-after": String(verdict.retryAfterSeconds) },
      );
    }

    app.repos.apiKeys.touch(record.id);
    request.apiKeyRecord = record;
  });
};
```

The check runs after key verification (an attacker with an invalid key cannot consume someone's quota) and before `touch()` (rejected requests don't cause a DB write under abuse).

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/rate-limit-enforcement.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 5: Run the full suite (auth behavior changed)**

Run: `npm test`
Expected: all tests pass. Existing keys in tests default to `rateLimitPerMinute: 60` until Task 4, and no test issues 60+ requests with one key, so nothing should trip.

- [ ] **Step 6: Commit**

```bash
git add src/auth/auth-plugin.ts tests/rate-limit-enforcement.test.ts
git commit -m "feat(auth): enforce per-key rate_limit_per_minute with 429 + Retry-After"
```

---

### Task 4: Default to unlimited + one-time migration

**Files:**
- Modify: `src/auth/api-keys.ts:62`
- Modify: `src/db/database.ts:35-47`
- Test: `tests/migrations.test.ts` (create)

**Interfaces:**
- Consumes: `createDatabase(path)` and `loadSchemaSql()` from `src/db/database.ts` (both already exported).
- Produces: new keys default to `rateLimitPerMinute: 0`; opening any DB with `user_version < 1` resets all stored limits to 0 exactly once and stamps `user_version = 1`.

- [ ] **Step 1: Write the failing test**

Create `tests/migrations.test.ts`:

```typescript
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/migrations.test.ts`
Expected: FAIL — stored limit stays 60, `user_version` stays 0, and the default-key test gets 60.

- [ ] **Step 3: Implement default change and migration**

In `src/auth/api-keys.ts` line 62, change:

```typescript
      rateLimitPerMinute: limits.rateLimitPerMinute ?? 0,
```

In `src/db/database.ts`, replace `applyMigrations`:

```typescript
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

  // One-time data migrations, gated by PRAGMA user_version (must not re-run:
  // they would overwrite values the operator set afterwards).
  const userVersion = db.pragma("user_version", { simple: true }) as number;
  if (userVersion < 1) {
    // rate_limit_per_minute defaulted to 60 but was never enforced. Enforcement
    // treats 0 as unlimited — reset the default nobody chose.
    db.prepare("UPDATE api_keys SET rate_limit_per_minute = 0").run();
    db.pragma("user_version = 1");
  }
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/migrations.test.ts`
Expected: PASS (3 tests).

- [ ] **Step 5: Run the full suite (default changed)**

Run: `npm test`
Expected: all pass. If a test asserts the old default of 60 on a created key, update that assertion to 0 — explicit limits (like `rateLimitPerMinute: 120` in `tests/auth.test.ts`) are unaffected.

- [ ] **Step 6: Commit**

```bash
git add src/auth/api-keys.ts src/db/database.ts tests/migrations.test.ts
git commit -m "feat(db): default new keys to unlimited rate, one-time reset of legacy 60s"
```

---

### Task 5: `--rate-limit` option in the admin CLI

**Files:**
- Modify: `src/admin/cli.ts:64-90`
- Modify: `tests/admin-cli.test.ts`

**Interfaces:**
- Consumes: `createApiKey(name, scopes, { rateLimitPerMinute })` from `src/auth/api-keys.ts` (existing signature).
- Produces: `create-key <project> <name> [--scopes ...] [--rate-limit <n>]`; output JSON `record` gains `rateLimitPerMinute: number`.

- [ ] **Step 1: Write the failing tests**

Add to the `describe("admin CLI", ...)` block in `tests/admin-cli.test.ts`:

```typescript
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
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run tests/admin-cli.test.ts`
Expected: FAIL — `error: unknown option '--rate-limit'`.

- [ ] **Step 3: Implement the option**

In `src/admin/cli.ts`, add next to the other parse helpers:

```typescript
function parseRateLimit(input: string): number {
  const value = Number.parseInt(input, 10);
  if (!Number.isInteger(value) || value < 0 || String(value) !== input.trim()) {
    throw new Error(`Invalid --rate-limit: ${input} (expected an integer >= 0)`);
  }
  return value;
}
```

Replace the `create-key` command:

```typescript
  program
    .command("create-key")
    .argument("<project>", "project name")
    .argument("<name>", "API key name")
    .option("--scopes <comma-list>", "comma-separated scopes", "chat,stt,tts")
    .option("--rate-limit <n>", "max requests per minute, 0 = unlimited", "0")
    .description("Create an API key for a project")
    .action(
      async (
        projectName: string,
        name: string,
        commandOptions: { scopes: string; rateLimit: string },
      ) => {
        const scopes = parseScopes(commandOptions.scopes);
        const rateLimitPerMinute = parseRateLimit(commandOptions.rateLimit);
        const output = await options.withRepositories((repos) => {
          const project = getOrCreateProject(repos, projectName);
          const apiKey = createApiKey(name, scopes, { rateLimitPerMinute });
          const record = repos.apiKeys.create({
            projectId: project.id,
            ...apiKey.record,
          });

          return {
            apiKey: apiKey.plaintext,
            record: {
              id: record.id,
              prefix: record.prefix,
              scopes: record.scopes,
              rateLimitPerMinute: record.rateLimitPerMinute,
            },
          };
        });
        options.writeJson(output);
      },
    );
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx vitest run tests/admin-cli.test.ts`
Expected: PASS (7 tests — 5 existing + 2 new).

- [ ] **Step 5: Commit**

```bash
git add src/admin/cli.ts tests/admin-cli.test.ts
git commit -m "feat(admin): --rate-limit option on create-key"
```

---

### Task 6: CI workflow + README badge

**Files:**
- Create: `.github/workflows/ci.yml`
- Modify: `README.md:1-3`

**Interfaces:**
- Consumes: `npm run lint`, `npm test`, `npm run build` (existing package.json scripts); `Dockerfile` at repo root.
- Produces: CI on push/PR to `main`; badge in README. Task 8 pushes this so the first CI run happens on the new repo.

- [ ] **Step 1: Create the workflow**

Create `.github/workflows/ci.yml`:

```yaml
name: CI

on:
  push:
    branches: [main]
  pull_request:

jobs:
  checks:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
      - run: npm ci
      - run: npm run lint
      - run: npm test
      - run: npm run build

  docker:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: docker build .
```

Node 22 matches `FROM node:22-bookworm-slim` in the Dockerfile.

- [ ] **Step 2: Add the badge to README**

In `README.md`, after the `# AI Lab` heading (line 1), insert:

```markdown
[![CI](https://github.com/mmaximov97/selfhost-ai-lab/actions/workflows/ci.yml/badge.svg)](https://github.com/mmaximov97/selfhost-ai-lab/actions/workflows/ci.yml)
```

- [ ] **Step 3: Sanity-check the workflow steps locally**

Run: `npm ci && npm run lint && npm test && npm run build`
Expected: all succeed — the same commands CI will run.

- [ ] **Step 4: Commit**

```bash
git add .github/workflows/ci.yml README.md
git commit -m "ci: GitHub Actions workflow (checks + docker build) with README badge"
```

---

### Task 7: Docs — new repo URL, scrub, rate limit docs, roadmap

**Files:**
- Modify: `README.md` (clone URL :46, create-key example :63, new Roadmap section before `## License` :214)
- Modify: `CONTRIBUTING.md:8`
- Modify: `SECURITY.md:7`
- Modify: `docs/setup.md:91`
- Modify: `docs/2026-07-01-stt-pipeline-rework-design.md:9`

**Interfaces:**
- Consumes: nothing from other tasks (pure doc edits; Task 5's CLI flag is documented here).
- Produces: all GitHub URLs point at `mmaximov97/selfhost-ai-lab`; README documents rate limiting and the roadmap.

- [ ] **Step 1: Update repo URLs**

Replace `mmaximov97/ai-lab` with `mmaximov97/selfhost-ai-lab` in exactly these lines (verify with `grep -rn 'mmaximov97/ai-lab' --include='*.md' .` after — the design/plan docs in `docs/` may keep the old name in prose describing history, but these four must change):

- `README.md:46` → `git clone https://github.com/mmaximov97/selfhost-ai-lab.git`
- `CONTRIBUTING.md:8` → `git clone https://github.com/mmaximov97/selfhost-ai-lab.git`
- `SECURITY.md:7` → advisory URL `https://github.com/mmaximov97/selfhost-ai-lab/security/advisories/new`
- `docs/setup.md:91` → `git clone git@github.com:mmaximov97/selfhost-ai-lab.git ~/ai-lab`

- [ ] **Step 2: Scrub the private IP**

In `docs/2026-07-01-stt-pipeline-rework-design.md:9`, replace:

```
On the production server (10.0.0.3, GTX 1660, 6 GB VRAM) long-audio transcription
```

with:

```
On the reference deployment (GTX 1660, 6 GB VRAM) long-audio transcription
```

- [ ] **Step 3: Document rate limiting in the README quickstart**

In `README.md` around line 63, after the `create-key` example line, add:

```markdown
Keys are unlimited by default. To cap a key, pass `--rate-limit <requests-per-minute>`
(enforced per key with a fixed one-minute window; over-limit requests get
HTTP 429 with a `Retry-After` header). `concurrency_limit` is reserved and
not enforced yet.
```

- [ ] **Step 4: Add the Roadmap section**

In `README.md`, insert before `## License`:

```markdown
## Roadmap

Planned work, roughly in order of leverage — contributions welcome:

- `/v1/embeddings` (llama.cpp supports it; unlocks RAG use cases)
- Ollama as an alternative chat backend (no manual GGUF management)
- Admin HTTP API + minimal web UI (manage projects/keys without SSH)
- `GET /v1/usage` — per-project usage reporting from the existing `usage_events` table
- Realtime/streaming STT over WebSocket
- Enforce `concurrency_limit` (currently reserved on API keys)
- `x-ratelimit-*` response headers on successful responses
- API key expiry and rotation
```

- [ ] **Step 5: Verify no stale references remain**

Run: `grep -rn 'mmaximov97/ai-lab' --include='*.md' . | grep -v node_modules | grep -v docs/2026-07-07` and `grep -rn '10\.0\.0\.3' --include='*.md' . | grep -v node_modules | grep -v docs/2026-07-07`
Expected: no output (the 2026-07-07 design/plan docs are allowed to mention the old name/IP as history).

- [ ] **Step 6: Commit**

```bash
git add README.md CONTRIBUTING.md SECURITY.md docs/setup.md docs/2026-07-01-stt-pipeline-rework-design.md
git commit -m "docs: selfhost-ai-lab repo URLs, rate limit docs, roadmap, scrub private IP"
```

---

### Task 8: Create the private GitHub repo and push

**Files:** none (git/GitHub operations).

**Interfaces:**
- Consumes: all prior tasks committed on `public-release`.
- Produces: private repo `mmaximov97/selfhost-ai-lab` with `public-release` pushed as `main`; owner flips visibility to public manually after review.

- [ ] **Step 1: Final verification of the branch**

```bash
npm test && npm run lint && npm run build
git log --oneline -12
git status --short
```

Expected: suite green, working tree clean, history shows the hardening commits on `public-release`.

- [ ] **Step 2: Check gh auth**

Run: `gh auth status`
Expected: logged in as `mmaximov97`. If not, stop and ask the user to run `! gh auth login`.

- [ ] **Step 3: Create the private repo and push**

```bash
gh repo create mmaximov97/selfhost-ai-lab --private \
  --description "Self-hosted OpenAI-compatible AI gateway: LLM chat, STT, TTS and voice cloning on your own hardware"
git remote add public https://github.com/mmaximov97/selfhost-ai-lab.git
git push public public-release:main
```

Expected: push succeeds; the new repo's `main` is the curated history (13 clean commits + this work). Do NOT push any other branch to this remote.

- [ ] **Step 4: Verify**

```bash
gh repo view mmaximov97/selfhost-ai-lab --json name,visibility,defaultBranchRef
gh run list --repo mmaximov97/selfhost-ai-lab --limit 3
```

Expected: `"visibility": "PRIVATE"`, default branch `main`, first CI run triggered by the push (it should pass — the same commands were verified locally in Step 1).

- [ ] **Step 5: Hand off to the owner**

Not a code step — report to the user:

1. Review the repo on GitHub, then flip Settings → General → Danger Zone → Change visibility → Public.
2. Revoke the leaked keys on the server (`ailab_f1PeS2T5_…`, `ailab_5sX3uoQj_…`) before or immediately after going public.

---

## Self-Review Notes

- Spec coverage: rate limiting semantics/migration/enforcement/tests → Tasks 1–5; CI → Task 6; repo prep steps 1–5 of the spec → Tasks 6–8; roadmap → Task 7. Concurrency-limit "reserved" documentation → Task 7 Step 3.
- Type consistency: `RateLimitVerdict`/`check()` (Task 1) match usage in Task 3; `ApiError` 5-arg constructor (Task 2) matches the throw in Task 3; `parseRateLimit` return feeds `ApiKeyLimits.rateLimitPerMinute` (existing optional number).
- The `rate_limit_error` type string is new but flows through the existing `type` field on ApiError — no type union restricts it.
