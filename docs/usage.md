# AI Lab Usage Guide

Use AI Lab as a private OpenAI-compatible gateway for local LLM, speech-to-text, text-to-speech, and voice cloning workloads.

## Production Endpoint

Current public endpoint:

```text
https://ai-lab.example.com/v1
```

Environment variables for client projects:

```env
OPENAI_BASE_URL=https://ai-lab.example.com/v1
OPENAI_API_KEY=ailab_project_key
```

Use a key with only the scopes the project needs:

| Scope | Allows |
| --- | --- |
| `chat` | `POST /v1/chat/completions` |
| `stt` | `POST /v1/audio/transcriptions`, `POST /v1/audio/transcriptions/async` |
| `tts` | `POST /v1/audio/speech` |
| `voice_clone` | `POST /v1/voice-profiles`, `POST /v1/jobs` (type `voice.clone.speech`) |
| `admin` | reserved for administrative workflows |

## Get Or Create An API Key

For a project-specific key:

```bash
ssh user@your-server
cd ~/ai-lab
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js create-project my-project
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js create-key --scopes chat,stt,tts my-project "production client"
```

Add `--rate-limit <n>` to cap the key to `n` requests per minute (`0` = unlimited, the default).

The `create-key` command prints the plaintext key once. Store it in the client project's secret manager or `.env`.

## Resource Management

AI Lab runs on a GTX 1660 (6 GB VRAM). The model-manager uses an **exclusive strategy**: only one GPU backend is active at a time. When a job requests a backend, the model-manager stops the current one before starting the requested backend.

Backend mapping:

| Job type / request | Backend activated |
| --- | --- |
| `POST /v1/chat/completions` (async job) | `llama` |
| `audio.transcription` job | `speaches` |
| `audio.speech` job (model `local/qwen-tts`) | `qwen` |
| `voice.clone.speech` job (provider `fish`) | `fish` |
| `voice.clone.speech` job (provider `qwen`) | `qwen` |

Check the current active backend:

```bash
ssh user@your-server
docker compose -f ~/ai-lab/docker-compose.yml exec model-manager \
  node -e "fetch('http://localhost:8090/status').then(r=>r.json()).then(d=>console.log(JSON.stringify(d,null,2)))"
```

## LLM Chat

Sync (blocks until response):

```bash
curl -fsS "$OPENAI_BASE_URL/chat/completions" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "local/agent",
    "messages": [{"role": "user", "content": "Reply with exactly: ai lab ok"}],
    "max_tokens": 16
  }'
```

Available model aliases: `local/agent`, `local/fast`.

Streaming:

```bash
curl -N "$OPENAI_BASE_URL/chat/completions" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "local/agent",
    "stream": true,
    "messages": [{"role": "user", "content": "Give one concise AI Lab usage tip."}],
    "max_tokens": 64
  }'
```

A non-streaming request answers `202` with a job when the LLM is not loaded or other jobs are
waiting — poll it like any other job. A streaming request never gets a job back (streaming
clients can't read one): it waits until the model manager has the LLM loaded, then streams. If the
GPU can't be had, it gets `503` with `Retry-After`.

## Dictation

`POST /v1/dictate` (scope `stt`) — a short voice note in, cleaned-up text out. A fast Whisper model
transcribes it, then the small CPU model in `s1mini` fixes punctuation and filler words. Needs
`speaches` and `s1mini` running.

```bash
curl -fsS "$OPENAI_BASE_URL/dictate" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -F file=@note.m4a | jq -r .text
```

## Speech To Text (STT)

Default model: `Systran/faster-whisper-large-v3` (~3 GB VRAM, multilingual).

### Async (recommended for files >1s)

Submit job, poll until done:

```bash
JOB=$(curl -fsS "$OPENAI_BASE_URL/audio/transcriptions/async" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -F "file=@/path/to/audio.wav" \
  | jq -r .id)

# Poll
curl -fsS "$OPENAI_BASE_URL/jobs/$JOB" -H "authorization: Bearer $OPENAI_API_KEY" | jq .
```

On first use, speaches downloads the model from HuggingFace (~3 GB). Subsequent requests use the cache at `/data/docker/volumes/`.

To use a smaller model (faster, lower accuracy):

```bash
curl -fsS "$OPENAI_BASE_URL/audio/transcriptions/async" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -F "file=@audio.wav" \
  -F "model=Systran/faster-whisper-medium"
```

### Sync (short clips only)

Requires the model to already be loaded in speaches. No model-manager activation — use for quick round-trips when speaches is the active backend.

```bash
curl -fsS "$OPENAI_BASE_URL/audio/transcriptions" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -F "file=@audio.wav" \
  -F "model=Systran/faster-whisper-large-v3"
```

## Text To Speech (TTS)

TTS is served by speaches (piper backend). Verified Russian voice:

```bash
curl -fsS "$OPENAI_BASE_URL/audio/speech" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -o /tmp/output.mp3 \
  -d '{
    "model": "speaches-ai/piper-ru_RU-irina-medium",
    "voice": "irina",
    "input": "Привет, это тест синтеза речи."
  }'
```

To load additional piper voices, browse the speaches registry:

```bash
ssh user@your-server
docker compose -f ~/ai-lab/docker-compose.yml exec speaches \
  python3 -c "
import urllib.request, json
r = urllib.request.urlopen('http://localhost:8000/v1/registry')
data = json.load(r)
for m in data['data']:
    if m.get('task') == 'text-to-speech':
        print(m['id'], m.get('language'))
"
```

Load a new voice (downloads from HuggingFace, one-time):

```bash
# POST to speaches directly — replace MODEL_ID with HuggingFace model ID
docker compose -f ~/ai-lab/docker-compose.yml exec speaches \
  python3 -c "
import urllib.request
req = urllib.request.Request('http://localhost:8000/v1/models/MODEL_ID', method='POST')
print(urllib.request.urlopen(req).read().decode())
"
```

### Cloned voices via `/v1/audio/speech` (`local/qwen-tts`)

Passing `model: "local/qwen-tts"` instead of a Piper model switches
`/v1/audio/speech` from a synchronous response to the same async pattern used everywhere else in
AI Lab: `202` → poll `GET /v1/jobs/{id}` → download `GET /v1/jobs/{id}/output`.

```bash
JOB=$(curl -fsS "$OPENAI_BASE_URL/audio/speech" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "local/qwen-tts",
    "voice": "vpc_REPLACE_WITH_PROFILE_ID",
    "input": "Привет, это тест синтеза речи.",
    "language": "ru"
  }' | jq -r .id)

curl -fsS "$OPENAI_BASE_URL/jobs/$JOB" -H "authorization: Bearer $OPENAI_API_KEY" | jq .

curl -fsS "$OPENAI_BASE_URL/jobs/$JOB/output" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -o /tmp/cloned.wav
```

`local/qwen-tts` has no built-in speakers — **`voice` must be a `vpc_` profile id** (scope
`voice_clone`, profile owned by your project); anything else is rejected with `400`. The former
`local/xtts` backend is retired and now answers `400` pointing at `local/qwen-tts`.

`local/qwen-tts` supports ten languages via `language` (default `ru`): `zh`, `en`, `ja`, `ko`,
`de`, `fr`, `ru`, `pt`, `es`, `it`. It also **ignores `speed`, `temperature`, and
`repetition_penalty`** — they have no Qwen equivalent; passing them does nothing (the worker logs a warning).

## Voice Cloning

Voice cloning synthesizes speech in a specific person's voice from a short reference audio.

### 1. Create a voice profile

Upload 3–30 seconds of clean speech (WAV or MP3):

```bash
curl -fsS -X POST "$OPENAI_BASE_URL/voice-profiles" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -F "name=My Voice" \
  -F "file=@reference.wav"
```

Returns a profile ID (`vpc_…`). List existing profiles:

```bash
curl -fsS "$OPENAI_BASE_URL/voice-profiles" -H "authorization: Bearer $OPENAI_API_KEY"
```

### 2. Submit a voice clone job

```bash
JOB=$(curl -fsS -X POST "$OPENAI_BASE_URL/jobs" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -d '{
    "type": "voice.clone.speech",
    "request": {
      "voice_id": "vpc_REPLACE_WITH_PROFILE_ID",
      "input": "Текст который нужно озвучить.",
      "language": "ru",
      "provider": "qwen"
    }
  }' | jq -r .id)
```

`provider` can be `qwen` (default) or `fish`.

### 3. Poll and download

```bash
# Check status
curl -fsS "$OPENAI_BASE_URL/jobs/$JOB" -H "authorization: Bearer $OPENAI_API_KEY" | jq .

# Download audio when succeeded
curl -fsS "$OPENAI_BASE_URL/jobs/$JOB/output" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -o /tmp/cloned.wav
```

Typical latency: ~10–15s for a short phrase (Qwen3-TTS on GPU). First request may take longer if the model needs to load.

## Job Queue

Long-running operations (transcription, voice clone) run as async jobs via BullMQ + Redis. The worker retries up to 3 times with exponential backoff (5s base) on transient backend errors.

Check job status:

```bash
curl -fsS "$OPENAI_BASE_URL/jobs/job_XXXX" -H "authorization: Bearer $OPENAI_API_KEY"
```

Status values: `queued` → `running` → `succeeded` | `failed`.

Cancel a job with `DELETE /v1/jobs/{id}`: a queued job leaves the queue (`200`), a running one is
asked to stop (`202`) and the row moves to `cancelled`. Only transcription actually frees the GPU
early; other job types run to completion and their result is discarded.

## Starting Services

Default (gateway + redis + worker):

```bash
ssh user@your-server
cd ~/ai-lab
docker compose up -d
```

Add model backends:

```bash
docker compose --profile models up -d llama speaches qwen-tts
```

## Provider Health Checks

```bash
curl -s http://your-server:8080/healthz    # gateway
curl -s http://your-server:8080/readyz     # dependencies
```

Public `/v1` routes require API keys — `401 Unauthorized` without one.

## Troubleshooting

| Error | Likely cause |
| --- | --- |
| `401 Unauthorized` | Key missing or invalid |
| `403 Forbidden` | Key valid but wrong scope |
| `503` on chat | llama backend down or model loading |
| `503` on STT/TTS | speaches backend down or model not loaded |
| `503` on voice clone | qwen/fish backend down |
| `400` on `local/qwen-tts` | `voice` is not a `vpc_` profile id |
| Job `failed` for `local/qwen-tts` with an unsupported-language message | an unsupported `language` — the job is accepted (`202`) and fails asynchronously, naming the language, rather than being rejected up front |
| Job `failed` with `no such column` | DB schema stale — restart gateway (auto-migrates) |

If the WireGuard URL works but the public URL fails, check:

- DNS for `ai-lab.example.com`
- VPS Nginx config
- Certbot certificate status
- WireGuard connectivity from VPS to `your-server`

## Dashboards

```bash
docker compose --profile observability up -d prometheus grafana
ssh -L 3000:127.0.0.1:3000 user@your-server
# Open http://127.0.0.1:3000 → AI Lab / AI Lab Overview
```
