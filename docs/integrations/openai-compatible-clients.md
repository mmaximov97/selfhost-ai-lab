# OpenAI-compatible Client Integration

Most projects can use `ai-lab` by changing base URL and API key.

```env
OPENAI_BASE_URL=http://ai-lab.local:8080/v1
OPENAI_API_KEY=ailab_project_key
```

For the current VPS-backed deployment:

```env
OPENAI_BASE_URL=https://ai-lab.example.com/v1
OPENAI_API_KEY=ailab_project_key
```

Recommended local model aliases:

| Alias | Purpose |
| --- | --- |
| `local/agent` | tool calling, schema JSON, agent workflows |
| `local/fast` | short classification and small extraction |
| `gpt-5.5` | local compatibility alias for OpenAI-like test configs |
| `anthropic/claude-3-5-haiku` | local compatibility alias for OpenRouter-style tests |

Create a project key from the source checkout when the gateway uses the same local database:

```bash
set -a
. ./.env.example
[ -f ./.env ] && . ./.env
set +a
npm run admin -- create-project my-project
npm run admin -- create-key my-project "local dev" --scopes chat
```

The `npm run admin` script does not load `.env` by itself. It must run with the same `AI_LAB_DATABASE_PATH` and `AI_LAB_ADMIN_BOOTSTRAP_KEY` environment as the gateway.

For Docker Compose deployments, create the key through the gateway service so the command uses the same `ai-lab-data` volume as the running container:

```bash
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js create-project my-project
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js create-key my-project "local dev" --scopes chat
```

For audio clients, use the same `/v1` base URL with `stt` and `tts` scopes:

```bash
npm run admin -- create-key my-project "voice workflow" --scopes chat,stt,tts
```

Docker audio key:

```bash
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js create-key my-project "voice workflow" --scopes chat,stt,tts
```

Do not create keys in a separate local `data/ai-lab.db` when the gateway is running from Docker volumes; the running container will not see them.

## Smoke Tests

Export the base URL and key first:

```bash
export OPENAI_BASE_URL=https://ai-lab.example.com/v1
export OPENAI_API_KEY=ailab_project_key
```

List models:

```bash
curl -fsS "$OPENAI_BASE_URL/models" \
  -H "authorization: Bearer $OPENAI_API_KEY"
```

Run a short chat completion:

```bash
curl -fsS "$OPENAI_BASE_URL/chat/completions" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "local/agent",
    "messages": [
      {
        "role": "user",
        "content": "Reply with exactly: ai lab ok"
      }
    ],
    "max_tokens": 16
  }'
```

Run a structured-output request:

```bash
curl -fsS "$OPENAI_BASE_URL/chat/completions" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "local/agent",
    "messages": [
      {
        "role": "user",
        "content": "Return JSON with keys status and provider."
      }
    ],
    "response_format": { "type": "json_object" },
    "max_tokens": 64
  }'
```

Run a streaming request:

```bash
curl -N "$OPENAI_BASE_URL/chat/completions" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -d '{
    "model": "local/agent",
    "stream": true,
    "messages": [
      {
        "role": "user",
        "content": "Give one short usage tip."
      }
    ],
    "max_tokens": 64
  }'
```

## Speech Endpoints

Use an API key with `stt` and `tts` scopes.

Generate speech:

```bash
curl -fsS "$OPENAI_BASE_URL/audio/speech" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -o /tmp/ai-lab-tts.wav \
  -d '{
    "model": "speaches-ai/Kokoro-82M-v1.0-ONNX",
    "voice": "af_heart",
    "input": "Hello from AI Lab text to speech.",
    "response_format": "wav"
  }'
```

Transcribe a WAV file:

```bash
curl -fsS "$OPENAI_BASE_URL/audio/transcriptions" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -F "file=@/tmp/ai-lab-tts.wav;type=audio/wav" \
  -F "model=Systran/faster-distil-whisper-small.en"
```

The current lab deployment uses Speaches for both speech endpoints:

| Capability | Verified model |
| --- | --- |
| STT | `Systran/faster-distil-whisper-small.en` |
| TTS | `speaches-ai/Kokoro-82M-v1.0-ONNX` |

## Error Checks

If a request returns `401`, the API key is missing or invalid.

If a chat request returns `403`, the key does not have the `chat` scope or the requested alias lacks a required capability.

If audio requests return `403`, create a key with `stt` and `tts` scopes.

If `/v1/*` works locally but not on your public domain, check your reverse proxy and TLS setup.
