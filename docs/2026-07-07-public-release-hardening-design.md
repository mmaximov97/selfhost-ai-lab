# Public Release Hardening — Design

Date: 2026-07-07
Status: approved

Three pieces of work to finish before publishing AI Lab as a public repository:
enforce per-key rate limiting, add a CI workflow, and prepare the new public
repo (`github.com/mmaximov97/selfhost-ai-lab`) with a roadmap of planned work.

## 1. Rate limiting

### Problem

`api_keys.rate_limit_per_minute` exists in the schema, is set on every key
(default 60), and is surfaced through the repositories layer — but nothing
enforces it. A visible knob that does nothing is worse than no knob: users who
set it believe they are protected.

### Semantics

- `rate_limit_per_minute = 0` means **unlimited**. Only explicitly set limits
  are enforced.
- The default for new keys changes from 60 to 0 in
  `generateApiKey()` (`src/auth/api-keys.ts`).
- The admin CLI `create-key` command gains `--rate-limit <n>` (requests per
  minute, default 0 = unlimited).
- `concurrency_limit` remains **unenforced**. It is documented as reserved and
  listed in the roadmap; enforcing it is out of scope here.

### Migration

Existing databases hold `rate_limit_per_minute = 60` on every key — a default
nobody chose. A one-time migration resets them to 0 (unlimited) so enforcement
cannot break existing clients.

The current `applyMigrations()` in `src/db/database.ts` only supports
idempotent `ALTER TABLE ... ADD COLUMN` statements wrapped in try/catch. A data
`UPDATE` must not re-run on every startup (it would wipe limits the operator
set later), so migrations gain a `PRAGMA user_version` gate:

- `user_version = 0` (fresh or pre-migration DB): run
  `UPDATE api_keys SET rate_limit_per_minute = 0`, then set `user_version = 1`.
- `user_version >= 1`: skip.

The existing try/catch ALTER list stays as-is for column additions.

### Enforcement

In `authPlugin`'s `onRequest` hook (`src/auth/auth-plugin.ts`), immediately
after the API key is verified:

- Fixed one-minute window keyed by epoch minute
  (`Math.floor(Date.now() / 60000)`).
- In-process state: `Map<keyId, { window: number; count: number }>`. A request
  in a new window overwrites the entry with `count = 1`.
- If `rateLimitPerMinute > 0` and the incremented count exceeds it, throw
  `ApiError` 429 with code `rate_limited` (already defined in
  `src/errors.ts`) and a `Retry-After` header set to the seconds remaining in
  the current window.

Deliberate simplifications (documented, not accidental):

- **In-memory, per-process.** Counters reset on gateway restart. The gateway is
  a single-process appliance (SQLite storage makes the same assumption); this
  is acceptable and keeps Redis out of the auth hot path. No fail-open /
  fail-closed question exists.
- **Fixed window, not sliding.** Allows a burst of up to 2× the limit across a
  window boundary. Acceptable for admission control on a self-hosted gateway.
- **No sweeper.** Stale map entries (one small object per key ever used) are
  negligible at this scale.
- **No `x-ratelimit-*` response headers** on successful responses yet — only
  `Retry-After` on 429. Headers are a roadmap item.

### Testing

In-memory SQLite via `makeTestApp()`, as elsewhere:

- Key with limit 2: third request within the window gets 429, body has
  `rate_limited` code, `Retry-After` header present and ≤ 60.
- Key with limit 0: many requests, none limited.
- Window rollover resets the counter (inject/mock time source).
- Two keys have independent counters.
- Migration: DB with `user_version = 0` and a key at 60 → key reads back 0 and
  `user_version = 1`; a limit set after migration survives a second startup.

## 2. CI workflow

`.github/workflows/ci.yml`, triggered on push and pull request to `main`.

- **checks** job: Node 22 (matches `Dockerfile`), `npm ci`,
  `npm run lint`, `npm test`, `npm run build`.
- **docker** job: `docker build .` to catch Dockerfile breakage.

A status badge goes at the top of `README.md`.

## 3. Public repo preparation

All work lands on the `public-release` branch of the current repo, which is
then pushed as `main` to a **new** GitHub repository
`mmaximov97/selfhost-ai-lab`. The old remote is never made public — its other
branches contain leaked keys and personal infrastructure.

Steps:

1. Implement rate limiting + CI (above) on `public-release`.
2. Update repo URLs from `mmaximov97/ai-lab` to `mmaximov97/selfhost-ai-lab`
   in `README.md`, `CONTRIBUTING.md`, `SECURITY.md`, `docs/setup.md`.
   The product name stays "AI Lab"; the `ailab_` key prefix is unchanged.
3. Scrub the remaining private detail: `docs/2026-07-01-stt-pipeline-rework-design.md`
   mentions "production server (10.0.0.3, …)" — replace with generic wording.
4. Add the Roadmap section to `README.md` (below).
5. Create the GitHub repo **private** via `gh repo create`, push
   `public-release` as `main`. The owner reviews it on GitHub and flips it to
   public manually — the moment of publication stays a human decision.

Operational reminder (server-side, outside this repo): revoke the two leaked
keys `ailab_f1PeS2T5_…` and `ailab_5sX3uoQj_…` before or immediately after
the repo goes public.

## 4. Roadmap section (README)

A short "Roadmap" list of known gaps and planned work, marked
"contributions welcome":

- `/v1/embeddings` (llama.cpp supports it; unlocks RAG)
- Ollama as an alternative chat backend
- Admin HTTP API + minimal web UI (no SSH required to manage keys)
- `GET /v1/usage` — per-project usage reporting from `usage_events`
- Realtime/streaming STT over WebSocket
- Enforce `concurrency_limit` (currently reserved, not enforced)
- `x-ratelimit-*` response headers
- API key expiry and rotation
