# Using AI Lab as an OpenAI-compatible provider

This document describes how to connect a deployed AI Lab server as a private OpenAI-compatible provider in your projects.

## Provider Contract

Use this base URL for OpenAI-compatible clients:

```env
OPENAI_BASE_URL=https://ai-lab.example.com/v1
```

Do not commit API keys. Create a separate AI Lab project/key per client project and store it in that project's `.env` or secret manager.

Recommended public model aliases:

| Alias | Use |
| --- | --- |
| `local/agent` | default for agent workflows, structured JSON, tool-style prompts |
| `local/fast` | short extraction, classification, lightweight checks |

Speech backend values:

| Capability | Value |
| --- | --- |
| STT model | `Systran/faster-distil-whisper-small.en` |
| TTS model | `speaches-ai/Kokoro-82M-v1.0-ONNX` |
| TTS voice | `af_heart` |

Current active LLM default is Qwen2.5 Coder 7B. Qwen3 models are available for experiments, but they can return reasoning-only content through llama.cpp unless prompts include `/no_think`.

## Create Project Keys

Run these commands on the AI Lab host:

```bash
ssh user@your-server
cd ~/ai-lab
```

Create a chat-only key:

```bash
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js create-project my-solution
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js create-key my-solution "prod chat" --scopes chat
```

Create a voice-enabled key:

```bash
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js create-project my-voice-solution
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js create-key my-voice-solution "prod voice" --scopes chat,stt,tts
```

The key is printed once. Store it as the relevant project secret. Do not reuse the bootstrap key from `.initial-api-key.json` for normal applications.

## Generic OpenAI-compatible Projects

Use this when a project uses the OpenAI SDK or any client that supports `OPENAI_BASE_URL`.

```env
OPENAI_BASE_URL=https://ai-lab.example.com/v1
OPENAI_API_KEY=ailab_project_key
OPENAI_MODEL=local/agent
```

Node example:

```ts
import OpenAI from "openai";

const client = new OpenAI({
  baseURL: process.env.OPENAI_BASE_URL,
  apiKey: process.env.OPENAI_API_KEY,
});

const res = await client.chat.completions.create({
  model: process.env.OPENAI_MODEL ?? "local/agent",
  messages: [{ role: "user", content: "Return JSON with key status." }],
  response_format: { type: "json_object" },
});
```

Smoke test:

```bash
curl -fsS "$OPENAI_BASE_URL/chat/completions" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "local/agent",
    "messages": [{ "role": "user", "content": "Reply with exactly: ai lab ok" }],
    "max_tokens": 16
  }'
```

## OpenRouter-shaped Projects

Use this for projects that use the OpenAI SDK but name their environment variables `OPENROUTER_*`.

```env
OPENROUTER_BASE_URL=https://ai-lab.example.com/v1
OPENROUTER_API_KEY=ailab_project_key
OPENROUTER_MODEL=local/agent
OPENROUTER_JSON=1
```

This works only when the code uses an OpenAI-compatible client under the hood. It will not work with an SDK that speaks a provider-specific protocol.

## Voice (STT/TTS) clients

For apps that consume the speech endpoints, use a key with `stt` and `tts` scopes:

```env
STT_API_URL=https://ai-lab.example.com/v1
STT_API_KEY=ailab_project_key
STT_MODEL=Systran/faster-distil-whisper-small.en

TTS_PROVIDER=openai
TTS_API_URL=https://ai-lab.example.com/v1
TTS_API_KEY=ailab_project_key
TTS_MODEL=speaches-ai/Kokoro-82M-v1.0-ONNX
TTS_VOICE=af_heart
```

Smoke test:

```bash
curl -fsS "$TTS_API_URL/audio/speech" \
  -H "authorization: Bearer $TTS_API_KEY" -H "content-type: application/json" \
  -o /tmp/ai-lab-tts.wav \
  -d '{"model":"speaches-ai/Kokoro-82M-v1.0-ONNX","voice":"af_heart","input":"AI Lab voice integration is ready.","response_format":"wav"}'

curl -fsS "$STT_API_URL/audio/transcriptions" \
  -H "authorization: Bearer $STT_API_KEY" \
  -F "file=@/tmp/ai-lab-tts.wav;type=audio/wav" \
  -F "model=Systran/faster-distil-whisper-small.en"
```

## Apps that speak a provider-specific protocol

If an app uses a provider-specific SDK (for example the Anthropic Messages API) instead of an OpenAI-compatible client, you can't switch it with env vars alone — AI Lab exposes an OpenAI-compatible API. Add an OpenAI-compatible provider path in the app:

1. Add an `ai_lab` / `openai_compatible` provider option.
2. Use the OpenAI SDK with `baseURL=https://ai-lab.example.com/v1`.
3. Map the chat model name to `local/agent`.
4. Keep `response_format: { type: "json_object" }` for structured extraction.
5. Use a chat-only AI Lab key.

## Runtime Limits

AI Lab currently runs one active llama.cpp model at a time. Multiple client projects can call the gateway, but they share the same CPU-bound backend.

Recommended client behavior:

- Set request timeouts to at least `120s` for chat and `240s` for slow structured tasks.
- Keep per-project LLM concurrency low, usually `1` or `2`.
- Retry `502` / `503` with backoff; these usually mean llama.cpp is restarting or loading a model.
- Use `local/fast` for short classification/extraction if quality is enough.
- Avoid switching models while production jobs are running.

## Model Switching

On the AI Lab host:

```bash
cd ~/ai-lab
scripts/model-switch.sh --list
scripts/model-switch.sh --dry-run qwen3-4b
scripts/model-switch.sh qwen3-4b
scripts/model-switch.sh qwen2.5-coder-7b
```

Client projects continue to request `local/agent`; switching changes the active backend model behind `active.gguf`.

## Observability

Open Grafana through an SSH tunnel:

```bash
ssh -L 3000:127.0.0.1:3000 user@your-server
```

Then open:

```text
http://127.0.0.1:3000
```

Dashboard:

```text
AI Lab / AI Lab Overview
```

Use it to check request rate, HTTP errors, latency, token usage, audio usage, and jobs API traffic.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| `401 Unauthorized` | missing or wrong API key |
| `403 Forbidden` | key lacks `chat`, `stt`, or `tts` scope |
| `404` on root URL | expected; only `/v1/*` is public |
| `502` / `503` on chat | llama.cpp is down, loading, or restarting |
| empty `content` with Qwen3 | add `/no_think` or switch back to Qwen2.5 Coder |
| audio fails | verify Speaches container and model ids |

Minimal provider check:

```bash
curl -fsS https://ai-lab.example.com/v1/models \
  -H "authorization: Bearer $OPENAI_API_KEY"
```
