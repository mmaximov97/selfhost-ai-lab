# AI Lab Setup Guide

End-to-end setup for a fresh host. The result is a self-hosted OpenAI-compatible gateway with LLM, STT, TTS, and voice cloning running on a local GPU machine.

## Hardware Requirements

| Component | Minimum | Recommended |
| --- | --- | --- |
| GPU | 6 GB VRAM (NVIDIA) | 8 GB+ |
| RAM | 8 GB | 16 GB |
| Disk | 50 GB (OS + Docker) | + `/data` partition, 500 GB+ |
| OS | Ubuntu 22.04+ | Ubuntu 24.04 |

The lab uses an **exclusive GPU strategy**: only one model backend holds VRAM at a time. A GTX 1660 (6 GB) comfortably runs 7B-class LLMs, Whisper large-v3, piper TTS, and Qwen3-TTS. With two GPUs, set `GPU_COMPUTE` and `GPU_TRANSCRIBE` in `.env` (UUIDs from `nvidia-smi -L`): the LLM and voice cloning go to one card, transcription to the other, and each card gets its own VRAM budget.

---

## 1. Host Prerequisites

### NVIDIA drivers

```bash
sudo apt update
sudo apt install -y nvidia-driver-535  # or latest stable
sudo reboot
nvidia-smi  # verify after reboot
```

### Docker with NVIDIA container toolkit

```bash
# Docker
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER

# NVIDIA container toolkit
curl -fsSL https://nvidia.github.io/libnvidia-container/gpgkey | sudo gpg --dearmor -o /usr/share/keyrings/nvidia-container-toolkit-keyring.gpg
curl -s -L https://nvidia.github.io/libnvidia-container/stable/deb/nvidia-container-toolkit.list \
  | sed 's#deb https://#deb [signed-by=/usr/share/keyrings/nvidia-container-toolkit-keyring.gpg] https://#g' \
  | sudo tee /etc/apt/sources.list.d/nvidia-container-toolkit.list
sudo apt update && sudo apt install -y nvidia-container-toolkit
sudo nvidia-ctk runtime configure --runtime=docker
sudo systemctl restart docker
```

### (Optional) Move Docker data to a large disk

If `/data` is a separate large partition (e.g., 916 GB HDD):

```bash
sudo mkdir -p /data/docker /data/containerd

# /etc/docker/daemon.json
sudo tee /etc/docker/daemon.json <<'EOF'
{
  "data-root": "/data/docker",
  "runtimes": {
    "nvidia": {
      "path": "nvidia-container-runtime",
      "runtimeArgs": []
    }
  },
  "default-runtime": "nvidia"
}
EOF

# Prevent Docker from starting before the disk is mounted
sudo systemctl edit docker
```

Add to the override file:

```ini
[Unit]
After=data.mount
Requires=data.mount
```

Then:

```bash
sudo systemctl daemon-reload
sudo systemctl restart docker
```

---

## 2. Clone the Repository

```bash
git clone git@github.com:mmaximov97/selfhost-ai-lab.git ~/ai-lab
cd ~/ai-lab
```

---

## 3. Environment Configuration

Copy and edit the example:

```bash
cp .env.example .env
```

**Required** — must set before first run:

```env
AI_LAB_ADMIN_BOOTSTRAP_KEY=your-secret-bootstrap-key-min-8-chars
```

Generate a strong key:

```bash
openssl rand -hex 32
```

**Binding** — by default gateway binds to `127.0.0.1:8080` (localhost only). To expose on LAN:

```env
AI_LAB_BIND_ADDR=0.0.0.0
```

**GPU layers for llama.cpp** — set to the number of layers to offload to GPU. For GTX 1660 with a 7B Q4_K_M model:

```env
LLAMA_NGL=33
```

**Model manager profile:**

```env
MODEL_MANAGER_PROFILE=constrained_gpu   # GTX 1660 / single GPU — exclusive strategy
# MODEL_MANAGER_PROFILE=unified_memory  # Apple Silicon / CPU — concurrent strategy
```

**Voice cloning** (disabled by default):

```env
VOICE_CLONE_ENABLED=true
```

Full reference — all variables with defaults:

| Variable | Default | Description |
| --- | --- | --- |
| `AI_LAB_ADMIN_BOOTSTRAP_KEY` | *(required)* | Startup gate only (min 8 chars) — not itself an API key, see §6 |
| `AI_LAB_HOST` | `0.0.0.0` | Gateway listen host (inside container) |
| `AI_LAB_BIND_ADDR` | `127.0.0.1` | Host interface to bind |
| `AI_LAB_PORT` | `8080` | Host port |
| `AI_LAB_DATABASE_PATH` | `data/ai-lab.db` | SQLite file path |
| `AI_LAB_REDIS_URL` | `redis://redis:6379` | BullMQ queue |
| `AI_LAB_VOICE_PROFILES_DIR` | `data/voice-profiles` | Voice profile audio storage |
| `LLAMA_BASE_URL` | `http://llama:8080` | llama.cpp endpoint |
| `WHISPER_BASE_URL` | `http://speaches:8000` | STT endpoint |
| `PIPER_BASE_URL` | `http://speaches:8000` | TTS endpoint |
| `QWEN_TTS_BASE_URL` | `http://qwen-tts:8100` | Qwen3-TTS endpoint (voice cloning) |
| `GPU_COMPUTE` / `GPU_TRANSCRIBE` | *(empty)* | Optional GPU UUIDs for a two-card host |
| `MODEL_MANAGER_URL` | `http://model-manager:8090` | Resource switcher |
| `MODEL_MANAGER_PROFILE` | `constrained_gpu` | `constrained_gpu` or `unified_memory` |
| `LLAMA_NGL` | `33` | GPU layers for llama.cpp |
| `VOICE_CLONE_ENABLED` | `false` | Enable voice clone routes |
| `DEBUG_LOG_PROMPTS` | `false` | Log full prompt/response bodies |

---

## 4. LLM Model

llama.cpp reads from `./models/llm/active.gguf` (bind-mounted into the container as `/models`).

```bash
mkdir -p models/llm
# Download a GGUF model — example: Qwen2.5-Coder-7B
# Place it in models/llm/ and create the active symlink:
ln -sf qwen2.5-coder-7b-q4_k_m.gguf models/llm/active.gguf
```

The `llama.cpp:server` image starts with `--ctx-size 131072` (128k) plus `-ngl 99 --n-cpu-moe 99` and a `q8_0` KV cache — tuned for a MoE model split across GPU+CPU. Adjust the `command:` in `docker-compose.yml` for your card and model.

Use the switch script to change the active model without editing compose:

```bash
scripts/model-switch.sh --list
scripts/model-switch.sh qwen3-8b
scripts/model-switch.sh --dry-run qwen2.5-coder-7b
```

---

## 5. Start the Stack

### Core services (gateway + worker + redis)

```bash
docker compose up -d
```

### Add model backends

```bash
docker compose --profile models up -d llama speaches qwen-tts
```

Or all at once:

```bash
docker compose --profile models up -d
```

### Observability (optional)

```bash
docker compose --profile observability up -d prometheus grafana
```

Check everything is running:

```bash
docker compose ps
```

---

## 6. Bootstrap: Create Projects and API Keys

The gateway is running but has no usable API keys yet — `AI_LAB_ADMIN_BOOTSTRAP_KEY` only gates
startup, it is not an API key and cannot be used to call the gateway. Create a project and key:

```bash
# Load env (required for admin CLI)
set -a; . ./.env; set +a

# Create a project
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js create-project my-project

# Create an API key (prints the plaintext key once — save it)
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js \
  create-key --scopes chat,stt,tts my-project "production client"

# Key with voice cloning
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js \
  create-key --scopes chat,stt,tts,voice_clone my-project "voice client"

# Admin key (satisfies every scope check, incl. cross-project job reads)
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js \
  create-key --scopes admin my-project "admin"
```

### Model aliases

The gateway uses stable public names (`local/agent`) that map to backend model names. Aliases are stored in the DB:

```bash
docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js \
  upsert-model-alias local/agent my-backend-model-name

docker compose run --rm --no-deps --entrypoint node gateway dist/admin/cli.js \
  upsert-model-alias local/fast my-fast-model-name
```

---

## 7. Smoke Tests

Export your key:

```bash
export OPENAI_BASE_URL=http://your-server:8080/v1
export OPENAI_API_KEY=ailab_your_key_here
```

**Health:**

```bash
curl -s http://your-server:8080/healthz   # {"ok":true}
curl -s http://your-server:8080/readyz
```

**Chat:**

```bash
curl -fsS "$OPENAI_BASE_URL/chat/completions" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -d '{"model":"local/agent","messages":[{"role":"user","content":"Reply with exactly: ai lab ok"}],"max_tokens":16}'
```

**STT (async):**

```bash
JOB=$(curl -fsS "$OPENAI_BASE_URL/audio/transcriptions/async" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -F "file=@/path/to/audio.wav" | python3 -c 'import json,sys; print(json.load(sys.stdin)["id"])')

curl -fsS "$OPENAI_BASE_URL/jobs/$JOB" -H "authorization: Bearer $OPENAI_API_KEY"
```

**TTS:**

```bash
curl -fsS "$OPENAI_BASE_URL/audio/speech" \
  -H "authorization: Bearer $OPENAI_API_KEY" \
  -H "content-type: application/json" \
  -o /tmp/out.mp3 \
  -d '{"model":"speaches-ai/piper-ru_RU-irina-medium","voice":"irina","input":"Привет из AI Lab."}'
```

---

## 8. Networking

By default the gateway binds to `127.0.0.1:8080` — only accessible from the host. To expose it externally:

- **LAN only:** set `AI_LAB_BIND_ADDR=0.0.0.0` in `.env`
- **Public URL:** put Nginx in front as a reverse proxy with TLS (Certbot). Point DNS to the VPS, proxy to `your-server:8080` over WireGuard.

WireGuard tunnel setup: [docs/networking/](networking/).

---

## 9. Updates

```bash
cd ~/ai-lab
git pull
docker compose build gateway worker
docker compose up -d gateway worker
```

The gateway runs `applyMigrations()` on startup — new schema columns are added automatically to existing databases.

---

## 10. Compose Profiles Reference

| Profile | Services added |
| --- | --- |
| *(default)* | `gateway`, `worker`, `redis`, `model-manager` |
| `models` | + `llama`, `speaches`, `qwen-tts`, `fish-speech`, `s1mini` |
| `observability` | + `prometheus`, `grafana` |

Named volumes:

| Volume | Contents |
| --- | --- |
| `ai-lab-data` | SQLite DB, uploads, voice profiles |
| `ai-lab-logs` | Gateway and worker logs |
| `redis-data` | BullMQ queue state |
| `speaches-cache` | Whisper + piper model cache (`/home/ubuntu/.cache/huggingface`) |
| `qwen-tts-models` | Qwen3-TTS model weights |
| `fish-speech-models` | Fish Speech checkpoints |
| `prometheus-data` | Metrics TSDB |
| `grafana-data` | Grafana dashboards |

`./models` (local bind mount) — GGUF files for llama.cpp. Not a named volume; lives on the host filesystem.

---

## 11. Troubleshooting

**Gateway doesn't start:**

```bash
docker compose logs gateway --tail=50
```

Check that `AI_LAB_ADMIN_BOOTSTRAP_KEY` is set in `.env`.

**`/data` disk not mounted after reboot (Docker starts too early):**

```bash
sudo systemctl edit docker
# Add After=data.mount; Requires=data.mount
sudo systemctl daemon-reload
```

**speaches can't write model cache:**

Verify the volume mounts to `/home/ubuntu/.cache/huggingface` (not `/home/user/`).

**Model backend 503:**

```bash
docker compose logs speaches --tail=30
docker compose logs llama --tail=30
```

Check model-manager status:

```bash
docker compose exec model-manager \
  node -e "fetch('http://localhost:8090/status').then(r=>r.json()).then(d=>console.log(JSON.stringify(d,null,2)))"
```

**Corrupted Docker state after hard reboot:**

```bash
sudo systemctl stop docker docker.socket containerd
sudo rm -rf /data/containerd/io.containerd.metadata.v1.bolt/meta.db
sudo rm -rf /data/containerd/io.containerd.snapshotter.v1.overlayfs/snapshots/
sudo systemctl start containerd docker
docker compose up -d
```
