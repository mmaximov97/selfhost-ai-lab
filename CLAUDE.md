# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

AI Lab is a self-hosted OpenAI-compatible gateway written in TypeScript (Fastify). It routes chat/STT/TTS requests to local inference backends (llama.cpp, Speaches), enforces API key auth with scopes, records usage in SQLite, and exposes Prometheus metrics. It runs as a Docker Compose appliance.

## Commands

```bash
npm install          # install dependencies
npm run dev          # run locally with hot reload (tsx watch)
npm test             # run all tests (vitest)
npm run test:watch   # vitest in watch mode
npm run lint         # type-check only (tsc --noEmit)
npm run build        # compile to dist/ + copy assets
npm run admin -- <cmd>   # run admin CLI (requires env loaded first)
```

Run a single test file:
```bash
npx vitest run tests/auth.test.ts
```

Load env before `npm run dev` or `npm run admin` (no automatic `.env` loading):
```bash
set -a; . ./.env.example; [ -f ./.env ] && . ./.env; set +a
```

## Architecture

```
src/
  main.ts          — entrypoint: loads config, starts Fastify, wires job queue + ModelManagerClient
  app.ts           — buildApp(): creates Fastify instance, registers plugins/routes
  config.ts        — Zod-validated env → AppConfig (all env vars defined here)
  auth/
    auth-plugin.ts — Fastify plugin; injects apiKeyRecord onto request via onRequest hook
    api-keys.ts    — key generation (nanoid), prefix extraction, bcrypt-style hash verify
  db/
    schema.sql     — SQLite DDL: projects, api_keys, model_aliases, jobs, usage_events
    database.ts    — better-sqlite3 setup, runs schema.sql on open
    repositories.ts— typed query methods; the only place that touches SQLite directly
  routes/
    chat-routes.ts    — POST /v1/chat/completions → proxies to llama.cpp
    audio-routes.ts   — POST /v1/audio/transcriptions + /speech → proxies to Speaches
    model-routes.ts   — GET /v1/models → reads model_aliases table
    job-routes.ts     — POST/GET /v1/jobs (async job foundation)
    health-routes.ts  — /healthz, /readyz
  clients/
    llama-client.ts         — HTTP client for llama.cpp (streaming + non-streaming)
    whisper-client.ts       — HTTP client for Whisper/Speaches STT
    piper-client.ts         — HTTP client for Piper/Speaches TTS
    model-manager-client.ts — HTTP client for the model-manager sidecar (status, activate)
  models/
    model-registry.ts — requireModelCapability() guard used by routes
  jobs/
    job-service.ts — createQueuedJob(), JobQueue interface, BullMQ Queue factory
    worker.ts      — BullMQ worker process (separate from gateway)
    job-types.ts   — JobType enum
  usage/
    usage-service.ts — writes usage_events rows after each request
  metrics.ts       — prom-client counters/histograms; /metrics served unauthenticated
  errors.ts        — ApiError class + Fastify error handler
  logger.ts        — pino logger config
  request-context.ts — nanoid-based request ID generator
admin/
  cli.ts           — Commander CLI: create-project, create-key, upsert-model-alias
```

### Key Patterns

**Dependency injection via Fastify decorators.** `buildApp()` decorates the instance with `config`, `db`, `repos`, `jobQueue`, and `modelManager`. Routes access these as `app.config`, `app.repos`, etc. `modelManager` is `null` when not provided (e.g. in tests). Type declarations live in `src/fastify.d.ts` and `src/fastify-request.d.ts`.

**Auth flow.** The `authPlugin` runs an `onRequest` hook on all non-public paths (`/healthz`, `/readyz`, `/metrics`). It extracts the Bearer token, looks up the key by prefix (fast DB lookup), then verifies the hash. The verified `ApiKeyRecord` is attached to `request.apiKeyRecord`. Routes call `requireScope(request, 'chat')` etc. from `auth-plugin.ts`.

**Model aliases.** Clients use stable public names (e.g. `local/agent`). The `model_aliases` table maps these to the backend model name sent to llama.cpp. Admin CLI manages aliases; routes resolve them through `repos.modelAliases`.

**Async jobs.** `POST /v1/jobs` creates a DB record then enqueues to BullMQ (Redis). The worker process (`src/jobs/worker.ts`) processes jobs separately. If no `jobQueue` is provided (e.g. in tests), jobs are created in the DB but not enqueued.

**Backend availability guard.** Audio routes check `app.modelManager?.status()` before forwarding to a backend. If the required backend (e.g. `speaches` for Piper TTS) is not listed in `active_backends`, the route throws `ApiError 503 backend_unavailable`. The check is skipped when `modelManager` is `null`.

### Testing

Tests use an in-memory SQLite database. `tests/helpers/test-app.ts` exports `makeTestApp()` which calls `buildApp()` with `AI_LAB_DATABASE_PATH: ":memory:"`. `tests/helpers/fake-backends.ts` provides mock HTTP servers for llama.cpp/Whisper/Piper.

### Docker Compose Profiles

- (default) — `redis`, `gateway`
- `--profile models` — adds `llama` (llama.cpp)
- `--profile observability` — adds `prometheus`, `grafana`

The `worker` service runs the BullMQ worker. Admin commands run via `docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js`.

### Environment Variables

All env vars are validated by Zod in `src/config.ts`. Required: `AI_LAB_ADMIN_BOOTSTRAP_KEY` (min 8 chars). Defaults cover local dev. See `.env.example` for the full list including `LLAMA_BASE_URL`, `WHISPER_BASE_URL`, `PIPER_BASE_URL`, `MODEL_MANAGER_URL` (default `http://model-manager:8090`), `MODEL_MANAGER_PROFILE`.
