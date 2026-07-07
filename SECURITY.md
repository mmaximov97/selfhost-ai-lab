# Security

AI Lab is designed to run on a host **you control**, reached over localhost, a trusted LAN, or a VPN. It is not hardened for direct exposure to the public internet.

## Reporting a vulnerability

Please report security issues privately rather than opening a public issue. Open a [GitHub security advisory](https://github.com/mmaximov97/selfhost-ai-lab/security/advisories/new) or email the maintainer. You'll get an acknowledgement as soon as possible.

## Trust model & things to know before deploying

- **Unauthenticated operational endpoints.** `/healthz`, `/readyz`, and `/metrics` require no API key. `/metrics` can leak usage patterns. Keep them off the public internet (network-level protection).
- **API keys protect `/v1/*` routes.** Keys are scoped (`chat`, `stt`, `tts`, `voice_clone`, `admin`) and stored hashed in SQLite; the plaintext key is shown only once at creation.
- **`AI_LAB_ADMIN_BOOTSTRAP_KEY` is a secret.** The `.env.example` ships a placeholder (`change-me-create-real-key`). Set a long random value in `.env` before starting, and never commit `.env`.
- **The `model-manager` sidecar mounts the host Docker socket (`/var/run/docker.sock`) and runs as `root`.** This is required so it can start/stop backend containers for the single-GPU swap strategy — but it grants the container root-equivalent control of the host Docker daemon. Only run it on a host you trust, and do not expose its port. If you don't need backend swapping, you can omit the `model-manager` service.
- **`DEBUG_LOG_PROMPTS=true` logs prompt contents.** Keep it `false` outside debugging.
- **Bind to localhost by default.** `AI_LAB_BIND_ADDR=127.0.0.1` (and the observability bind address) keep ports private. Only change them when you intend to expose the service, and put a reverse proxy with TLS and access control in front.

## Hardening checklist

- [ ] Strong, unique `AI_LAB_ADMIN_BOOTSTRAP_KEY`
- [ ] `.env` is git-ignored and not world-readable
- [ ] Gateway bound to localhost / VPN, not `0.0.0.0` on a public NIC
- [ ] Reverse proxy enforces TLS and (optionally) IP allow-listing
- [ ] `/metrics`, Prometheus, and Grafana are not publicly reachable
- [ ] Per-project API keys with the minimum scopes needed
- [ ] `model-manager` runs only on a trusted host
