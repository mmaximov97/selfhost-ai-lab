import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";

describe("/docs serving", () => {
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  afterEach(async () => { await app?.close(); app = undefined; });

  async function make() {
    return buildApp({
      logger: false,
      config: loadConfig({ AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key", AI_LAB_DATABASE_PATH: ":memory:" }),
    });
  }

  it("serves the guide at /docs/ without a key", async () => {
    app = await make();
    const res = await app.inject({ method: "GET", url: "/docs/" });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("text/html");
    expect(res.body).toContain("AI Lab API");
  });

  it("serves openapi.yaml without a key", async () => {
    app = await make();
    const res = await app.inject({ method: "GET", url: "/docs/openapi.yaml" });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("openapi: 3.1");
  });

  it("redirects bare /docs to /docs/", async () => {
    app = await make();
    const res = await app.inject({ method: "GET", url: "/docs" });
    expect(res.statusCode).toBe(301);
    expect(res.headers.location).toBe("/docs/");
  });

  it("still requires auth on /v1 routes", async () => {
    app = await make();
    const res = await app.inject({ method: "GET", url: "/v1/models" });
    expect(res.statusCode).toBe(401);
  });
});
