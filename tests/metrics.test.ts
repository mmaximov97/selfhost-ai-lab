import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createApiKey } from "../src/auth/api-keys.js";
import { registry } from "../src/metrics.js";
import { makeTestApp } from "./helpers/test-app.js";

describe("health and errors", () => {
  let app: Awaited<ReturnType<typeof makeTestApp>> | undefined;

  afterEach(async () => {
    await app?.close();
  });

  it("returns healthz", async () => {
    app = await makeTestApp();
    const res = await app.inject({ method: "GET", url: "/healthz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it("returns readyz", async () => {
    app = await makeTestApp();
    const res = await app.inject({ method: "GET", url: "/readyz" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: true });
  });

  it("returns OpenAI-style 404 errors", async () => {
    app = await makeTestApp();
    const project = app.repos.projects.create("metrics-error-test");
    const key = createApiKey("metrics test", ["chat"]);
    app.repos.apiKeys.create({
      projectId: project.id,
      ...key.record,
    });

    const res = await app.inject({
      method: "GET",
      url: "/missing",
      headers: { authorization: `Bearer ${key.plaintext}` },
    });

    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({
      error: {
        message: "Route not found",
        type: "invalid_request_error",
        code: "route_not_found",
      },
    });
  });

  it("sets x-request-id", async () => {
    app = await makeTestApp();
    const res = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { "x-request-id": "req_test" },
    });
    expect(res.headers["x-request-id"]).toBe("req_test");
  });

  it("generates x-request-id when incoming header is blank", async () => {
    app = await makeTestApp();
    const res = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { "x-request-id": "" },
    });

    expect(res.headers["x-request-id"]).toMatch(/^req_/);
  });

  it("generates x-request-id when incoming header is whitespace", async () => {
    app = await makeTestApp();
    const res = await app.inject({
      method: "GET",
      url: "/healthz",
      headers: { "x-request-id": "   " },
    });

    expect(res.headers["x-request-id"]).toMatch(/^req_/);
  });
});

describe("metrics", () => {
  let app: Awaited<ReturnType<typeof makeTestApp>> | undefined;

  beforeEach(() => {
    registry.resetMetrics();
  });

  afterEach(async () => {
    await app?.close();
    registry.resetMetrics();
  });

  it("exposes Prometheus metrics without API key and records bounded route labels", async () => {
    app = await makeTestApp();

    await app.inject({ method: "GET", url: "/healthz" });
    const res = await app.inject({ method: "GET", url: "/metrics" });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/plain");
    expect(res.body).toContain("ai_lab_http_requests_total");
    expect(res.body).toContain(
      'ai_lab_http_requests_total{method="GET",route="/healthz",status="200"} 1',
    );
  });

  it("does not expose unmatched route query strings in metric labels", async () => {
    app = await makeTestApp();

    await app.inject({ method: "GET", url: "/missing?token=plain-secret" });
    const res = await app.inject({ method: "GET", url: "/metrics" });

    expect(res.statusCode).toBe(200);
    expect(res.body).toContain(
      'ai_lab_http_requests_total{method="GET",route="__unmatched__",status="401"} 1',
    );
    expect(res.body).not.toContain("plain-secret");
    expect(res.body).not.toContain("/missing?token=");
  });
});
