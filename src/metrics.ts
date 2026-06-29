import client from "prom-client";

export const registry = new client.Registry();

client.collectDefaultMetrics({ register: registry });

export const httpRequests = new client.Counter({
  name: "ai_lab_http_requests_total",
  help: "HTTP requests by endpoint, method, and status",
  labelNames: ["method", "route", "status"] as const,
  registers: [registry],
});

export const httpDuration = new client.Histogram({
  name: "ai_lab_http_request_duration_ms",
  help: "HTTP request duration in milliseconds",
  labelNames: ["method", "route", "status"] as const,
  buckets: [10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 15000, 30000],
  registers: [registry],
});

export const usageTokens = new client.Counter({
  name: "ai_lab_llm_tokens_total",
  help: "LLM token usage",
  labelNames: ["direction", "model"] as const,
  registers: [registry],
});

export const audioSeconds = new client.Counter({
  name: "ai_lab_audio_seconds_total",
  help: "Audio seconds processed or generated",
  labelNames: ["direction", "model"] as const,
  registers: [registry],
});
