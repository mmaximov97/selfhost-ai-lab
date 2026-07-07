# Contributing to AI Lab

Thanks for your interest! AI Lab is a self-hosted OpenAI-compatible gateway. Contributions — bug reports, docs, and code — are welcome.

## Getting started

```bash
git clone https://github.com/mmaximov97/selfhost-ai-lab.git ai-lab
cd ai-lab
npm install
cp .env.example .env   # set AI_LAB_ADMIN_BOOTSTRAP_KEY
```

Run the gateway locally without Docker (env is not auto-loaded):

```bash
set -a; . ./.env.example; [ -f ./.env ] && . ./.env; set +a
npm run dev
```

## Before opening a pull request

Run the full check suite — these must pass:

```bash
npm test          # vitest (uses an in-memory SQLite DB; no real backends needed)
npm run lint      # tsc --noEmit
npm run build     # compile + copy assets
```

- Add or update tests for behavior changes. Tests live in `tests/`; `tests/helpers/` provides an in-memory app (`makeTestApp()`) and fake backends.
- Keep new code consistent with the surrounding style (see [CLAUDE.md](CLAUDE.md) for the architecture map and key patterns).
- All SQLite access goes through `src/db/repositories.ts`; new env vars are defined and validated in `src/config.ts`.
- If you change the HTTP surface, update `docs-site/openapi.yaml` (there's a validity test) and the relevant docs.

## Commit & PR guidelines

- Use clear, conventional-style commit messages (e.g. `feat(audio): ...`, `fix(jobs): ...`, `docs: ...`).
- Keep PRs focused; describe what changed and why, and how you verified it.
- Don't commit secrets, real API keys, `.env`, or host-specific paths/IPs.

## Reporting bugs

Open an issue with: what you expected, what happened, steps to reproduce, your environment (OS, GPU, Docker version), and relevant logs (`docker compose logs gateway`). For security issues, follow [SECURITY.md](SECURITY.md) instead.
