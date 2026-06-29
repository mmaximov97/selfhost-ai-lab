# Dashboards And Observability

AI Lab exposes Prometheus metrics from the gateway and ships a Grafana dashboard.

## Components

| Component | Purpose | Default bind |
| --- | --- | --- |
| Gateway `/metrics` | Prometheus scrape target | gateway container only |
| Prometheus | stores metrics | `127.0.0.1:9090` |
| Grafana | dashboard UI | `127.0.0.1:3000` |

The observability ports are intentionally bound to localhost by default. Do not expose them directly to the public internet.

## Start Dashboards

On the AI Lab host:

```bash
cd ~/ai-lab
docker compose --profile observability up -d prometheus grafana
```

Check status:

```bash
docker compose --profile observability ps
curl -fsS http://127.0.0.1:9090/-/ready
curl -fsS http://127.0.0.1:3000/api/health
```

## Access Grafana

Use an SSH tunnel:

```bash
ssh -L 3000:127.0.0.1:3000 user@your-server
```

Open:

```text
http://127.0.0.1:3000
```

Default Grafana credentials are the image defaults unless changed in the environment:

```text
admin / admin
```

Change the password on first login.

## Dashboard

Provisioned dashboard:

```text
AI Lab / AI Lab Overview
```

Panels:

| Panel | What it shows |
| --- | --- |
| HTTP Requests | request rate grouped by route and status |
| HTTP Errors | 4xx and 5xx request rate |
| P95 HTTP Latency | p95 route latency from gateway histograms |
| LLM Tokens | input/output token rate grouped by model |
| Audio Seconds | audio usage rate grouped by model and direction |
| Jobs API Requests | async jobs API request rate |

To capture a screenshot of this dashboard (with the observability stack running), run `scripts/capture-screenshots.sh grafana` — it logs into Grafana, opens **AI Lab Overview** in kiosk mode, and writes `docs/images/grafana-overview.png`.

## Metrics Source

Prometheus config:

```text
prometheus/prometheus.yml
```

Current scrape target:

```yaml
scrape_configs:
  - job_name: ai-lab-gateway
    static_configs:
      - targets: ["gateway:8080"]
```

Grafana provisioning:

```text
grafana/provisioning/datasources/prometheus.yml
grafana/provisioning/dashboards/dashboards.yml
grafana/dashboards/ai-lab-overview.json
```

## Port Conflicts

If `9090` or `3000` is already used on the host, override the published ports in `.env`:

```env
AI_LAB_OBSERVABILITY_BIND_ADDR=127.0.0.1
AI_LAB_PROMETHEUS_PORT=9091
AI_LAB_GRAFANA_PORT=3000
```

Then restart observability:

```bash
docker compose --profile observability up -d prometheus grafana
```

Use the adjusted port in health checks:

```bash
curl -fsS http://127.0.0.1:9091/-/ready
```

Prometheus still runs on port `9090` inside Docker; only the host-published port changes.

## Public Access Policy

Recommended:

- expose only `https://ai-lab.example.com/v1` publicly
- keep Prometheus and Grafana on localhost or WireGuard only
- access dashboards through SSH tunnels
- do not proxy `/metrics`, `/healthz`, `/readyz`, Prometheus, or Grafana through the public VPS Nginx site
