<p align="center">
  <img src="docs/images/ai-lab-logo.png" alt="AI Lab logo" width="180">
</p>

<h1 align="center">AI Lab</h1>

<p align="center">
  <a href="https://github.com/mmaximov97/selfhost-ai-lab/actions/workflows/ci.yml"><img src="https://github.com/mmaximov97/selfhost-ai-lab/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
</p>

**Self-hosted, OpenAI-compatible AI gateway.** Turn one machine into a local provider of LLM chat, speech-to-text, and text-to-speech. Your projects point at a single OpenAI-compatible base URL instead of calling external provider APIs.

The gateway is written in TypeScript (Fastify) and runs as a Docker Compose appliance. It handles API keys, project isolation, model aliases, usage accounting, Prometheus metrics, and routing to local inference backends (llama.cpp, Speaches, Qwen3-TTS, Fish Speech).

> Built and tuned on a single 6 GB GPU (GTX 1660). It runs anywhere Docker + (optionally) an NVIDIA GPU is available, but several defaults are tuned for that card — see [Hardware & tuning](#hardware--tuning).

Every gateway serves a built-in `/docs` site — a quickstart guide plus an interactive OpenAPI reference at `/docs/reference.html` (Scalar, vendored — no external CDN).

## Features

**OpenAI-compatible endpoints**

- `POST /v1/chat/completions` — sync + streaming, async via jobs
- `GET /v1/models`
- `POST /v1/audio/transcriptions` — sync ≤ 16 MB, plus `/async` for files up to 2 GB (streamed to disk), optional speaker **diarization** (`diarize=true`)
- `POST /v1/audio/speech` — text-to-speech

**Beyond the OpenAI API**

- **Voice cloning** — `POST/GET/DELETE /v1/voice-profiles` + async synthesis (Qwen3-TTS / Fish Speech)
- Async job API — `POST /v1/jobs`, `GET /v1/jobs/:id`, `GET /v1/jobs/:id/output`
- API keys with scopes (`chat`, `stt`, `tts`, `voice_clone`, `admin`) and optional per-key rate limits
- SQLite usage database, Prometheus `/metrics`, Grafana dashboard
- A model-manager sidecar that swaps backends on a single GPU

## Architecture at a glance

```
client ──HTTPS──> gateway (Fastify) ──> llama.cpp        (chat)
                     │                  Speaches          (STT + TTS)
                     │                  Qwen3-TTS / Fish Speech (voice clone)
                     ├─ SQLite (keys, projects, usage)
                     ├─ Redis + BullMQ worker (async jobs)
                     └─ model-manager (GPU swap between backends)
```

See [CLAUDE.md](CLAUDE.md) for a full source-tree map.

## Quickstart

Requires Docker Engine + the Compose plugin. For GPU backends you also need recent NVIDIA drivers and the NVIDIA Container Toolkit. Full host setup (drivers, model download, Apple Silicon notes) is in **[docs/setup.md](docs/setup.md)**.

**1. Clone and configure**

```bash
git clone https://github.com/mmaximov97/selfhost-ai-lab.git ai-lab
cd ai-lab
cp .env.example .env
# REQUIRED: set a long random AI_LAB_ADMIN_BOOTSTRAP_KEY in .env
```

**2. Start the core gateway** (no model backends yet):

```bash
docker compose up -d redis gateway worker
curl -fsS http://localhost:8080/healthz   # {"ok":true}
```

**3. Create a project and an API key:**

```bash
docker compose exec gateway node dist/admin/cli.js create-project my-app
docker compose exec gateway node dist/admin/cli.js create-key my-app "local dev" --scopes chat,stt,tts
# prints the plaintext key once — save it
```

> Keys are unlimited by default. To cap one, pass `--rate-limit <requests-per-minute>` — enforced per key with a fixed one-minute window; over-limit requests get HTTP 429 with a `Retry-After` header. (`concurrency_limit` is reserved and not enforced yet.)

**4. Add a chat model.** Put a GGUF model where llama.cpp can find it (default `./models/llm/active.gguf`, override with `LLAMA_MODELS_DIR`):

```bash
mkdir -p models/llm
# download a GGUF (Qwen / Llama / Mistral / Gemma instruct, Q4/Q5) and symlink it:
ln -sf your-model.gguf models/llm/active.gguf
# or use the helper: scripts/model-switch.sh --list  /  scripts/model-switch.sh your-model
```

**5. Start the model backends and map a public alias:**

```bash
docker compose --profile models up -d
docker compose exec gateway node dist/admin/cli.js upsert-model-alias local/agent active.gguf --capabilities chat,tools,json_schema
```

Clients use the stable alias (`local/agent`), never the raw filename. See [docs/setup.md §4](docs/setup.md) for model selection (`npm run model:fit`) and GPU tuning flags.

**6. Make your first request:**

```bash
curl -fsS http://localhost:8080/v1/chat/completions \
  -H "authorization: Bearer $YOUR_KEY" \
  -H "content-type: application/json" \
  -d '{ "model": "local/agent", "messages": [{ "role": "user", "content": "Hello!" }] }'
```

### Single-GPU note

The `models` Compose profile defines the backends: `llama` (chat), `speaches` (STT + TTS), `qwen-tts` and `fish-speech` (voice cloning), plus `s1mini` (CPU, cleanup step of `/v1/dictate`). With `MODEL_MANAGER_PROFILE=constrained_gpu` (the default), they **do not all run at once** — the model-manager sidecar starts/stops them so the one GPU is used exclusively by whichever backend a request needs. On a host with plenty of VRAM (or Apple Silicon), set `MODEL_MANAGER_PROFILE=unified_memory` to run them concurrently.

## Use it from other projects

Point any OpenAI-compatible client at the gateway:

```env
OPENAI_BASE_URL=http://localhost:8080/v1      # or https://your-domain/v1 behind a reverse proxy
OPENAI_API_KEY=ailab_xxxxxxxx_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx
```

```bash
curl -fsS "$OPENAI_BASE_URL/chat/completions" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "local/agent",
    "messages": [{ "role": "user", "content": "Return JSON with keys status and message." }],
    "response_format": { "type": "json_object" }
  }'
```

Speech-to-text and text-to-speech (served by the bundled Speaches backend):

```bash
# TTS
curl -fsS "$OPENAI_BASE_URL/audio/speech" \
  -H "authorization: Bearer $OPENAI_API_KEY" -H "content-type: application/json" \
  -o out.wav \
  -d '{"model":"speaches-ai/Kokoro-82M-v1.0-ONNX","voice":"af_heart","input":"Hello from AI Lab.","response_format":"wav"}'

# STT
curl -fsS "$OPENAI_BASE_URL/audio/transcriptions" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -F "file=@out.wav;type=audio/wav" -F "model=Systran/faster-distil-whisper-small.en"
```

More: [Usage guide](docs/usage.md) · [OpenAI-compatible clients](docs/integrations/openai-compatible-clients.md) · [STT workflow](docs/stt-transcription-workflow.md)

## Voice cloning

Requires a reference-audio TTS backend (Qwen3-TTS or Fish Speech) and `VOICE_CLONE_ENABLED=true` in `.env`. Upload 3–30 s of clean reference audio, then synthesize via an async job:

```bash
curl -fsS "$OPENAI_BASE_URL/voice-profiles" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -F "name=My Voice" -F "file=@reference.wav;type=audio/wav"
# → { "id": "vpc_...", ... }
```

See [docs/usage.md](docs/usage.md) for the full create → poll → download flow. Keys need the `voice_clone` scope.

## Configuration

All settings come from environment variables, validated by Zod in `src/config.ts`. Copy `.env.example` to `.env` and edit. Key ones:

| Variable | Default | Purpose |
| --- | --- | --- |
| `AI_LAB_ADMIN_BOOTSTRAP_KEY` | _(required)_ | Bootstraps the first admin key. **Change before exposing.** |
| `AI_LAB_BIND_ADDR` | `127.0.0.1` | Host interface the gateway port binds to. |
| `MODEL_MANAGER_PROFILE` | `constrained_gpu` | `constrained_gpu` (swap on one GPU) or `unified_memory` (concurrent). |
| `LLAMA_MODELS_DIR` | `./models/llm` | Host dir holding `active.gguf`. |
| `LLAMA_NGL` | `33` | GPU layers offloaded (raise with more VRAM). |
| `WHISPER_COMPUTE_TYPE` | `int8_float32` | faster-whisper compute type (GTX 1660 workaround; use `float16` on most GPUs). |
| `VOICE_CLONE_ENABLED` | `false` | Enables the `/v1/voice-profiles` routes. |

The full list is in `.env.example` and `src/config.ts`.

## Hardware & tuning

The shipped defaults target a **6 GB NVIDIA GTX 1660 (Turing/TU116)** and will be suboptimal — or wrong — on other hardware:

- `WHISPER_COMPUTE_TYPE=int8_float32` works around broken FP16 on TU116; most GPUs are faster with `float16`.
- The `llama` command uses 128k context with `-ngl 99 --n-cpu-moe 99` and a `q8_0` KV cache, tuned for a MoE model split across GPU+CPU. Adjust `--ctx-size`, `-ngl`, and cache types for your card (see comments in `docker-compose.yml`).
- The single-GPU swap strategy assumes one GPU. With more VRAM, use `unified_memory`.

## Observability

```bash
docker compose --profile observability up -d
```

Prometheus on `127.0.0.1:9090`, Grafana on `127.0.0.1:3000` (default login `admin`/`admin`, provisioned **AI Lab Overview** dashboard). Metrics are also at `http://localhost:8080/metrics`. See [docs/observability/dashboards.md](docs/observability/dashboards.md).

[![AI Lab Overview Grafana dashboard](docs/images/grafana-overview.png)](docs/images/grafana-overview.png)

<details>
<summary>Regenerating this dashboard screenshot</summary>

Capture the dashboard shot (and, optionally, `/docs` site screenshots) from your own deployment with the observability stack running:

```bash
docker compose --profile observability up -d   # plus: docker compose up -d gateway
scripts/capture-screenshots.sh                  # writes docs/images/*.png
```

It fetches Playwright + Chromium on demand (nothing added to `package.json`). Pass `grafana` or `docs` to capture just one; override `GRAFANA_USER`/`GRAFANA_PASS` if you changed the defaults.

</details>

## Security

`/healthz`, `/readyz`, and `/metrics` are **unauthenticated**; API routes require a Bearer key. Do not expose the gateway directly to the internet — keep `AI_LAB_BIND_ADDR=127.0.0.1` and front it with a reverse proxy + TLS, or reach it over a VPN/WireGuard. The `model-manager` sidecar mounts the host Docker socket and runs as root. See **[SECURITY.md](SECURITY.md)** before deploying.

## Documentation

- [Setup guide](docs/setup.md) — host prerequisites, GPU/Apple Silicon notes, model download, full first-run
- [Usage guide](docs/usage.md) — endpoints, examples, model switching, operations
- [Use AI Lab as a provider](docs/integrations/using-ai-lab-as-a-provider.md) — wiring it into your apps
- [OpenAI-compatible clients](docs/integrations/openai-compatible-clients.md)
- [STT transcription workflow](docs/stt-transcription-workflow.md) — batch/async transcription
- [Observability & dashboards](docs/observability/dashboards.md)

## Development

```bash
npm install
npm test          # vitest
npm run lint      # tsc --noEmit
npm run build

# run locally without Docker (load env first — there is no auto .env loading):
set -a; . ./.env.example; [ -f ./.env ] && . ./.env; set +a
npm run dev
```

Contributions welcome — see [CONTRIBUTING.md](CONTRIBUTING.md).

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

## License

[MIT](LICENSE) © Mikhail Maksimov
