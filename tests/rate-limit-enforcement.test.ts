import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiKey } from "../src/auth/api-keys.js";
import { makeTestApp } from "./helpers/test-app.js";

describe("rate limit enforcement", () => {
  let app: Awaited<ReturnType<typeof makeTestApp>> | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await app?.close();
    app = undefined;
  });

  async function makeKey(appInstance: NonNullable<typeof app>, rateLimitPerMinute: number) {
    const project = appInstance.repos.projects.create(`rl-project-${rateLimitPerMinute}-${Math.random()}`);
    const key = createApiKey("rl key", ["chat"], { rateLimitPerMinute });
    appInstance.repos.apiKeys.create({ projectId: project.id, ...key.record });
    return key.plaintext;
  }

  function hit(appInstance: NonNullable<typeof app>, plaintext: string) {
    return appInstance.inject({
      method: "GET",
      url: "/missing",
      headers: { authorization: `Bearer ${plaintext}` },
    });
  }

  it("returns 429 with Retry-After once the per-minute limit is exceeded", async () => {
    app = await makeTestApp();
    const plaintext = await makeKey(app, 2);

    expect((await hit(app, plaintext)).statusCode).toBe(404);
    expect((await hit(app, plaintext)).statusCode).toBe(404);

    const limited = await hit(app, plaintext);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toMatchObject({
      error: { code: "rate_limited", type: "rate_limit_error" },
    });
    const retryAfter = Number(limited.headers["retry-after"]);
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
  });

  it("does not limit keys with rateLimitPerMinute = 0", async () => {
    app = await makeTestApp();
    const plaintext = await makeKey(app, 0);

    for (let i = 0; i < 100; i += 1) {
      expect((await hit(app, plaintext)).statusCode).toBe(404);
    }
  });

  it("allows requests again after the window rolls over", async () => {
    app = await makeTestApp();
    const plaintext = await makeKey(app, 1);

    expect((await hit(app, plaintext)).statusCode).toBe(404);
    expect((await hit(app, plaintext)).statusCode).toBe(429);

    vi.setSystemTime(new Date("2026-01-01T00:01:00.000Z"));
    expect((await hit(app, plaintext)).statusCode).toBe(404);
  });

  it("tracks limits per key", async () => {
    app = await makeTestApp();
    const first = await makeKey(app, 1);
    const second = await makeKey(app, 1);

    expect((await hit(app, first)).statusCode).toBe(404);
    expect((await hit(app, first)).statusCode).toBe(429);
    expect((await hit(app, second)).statusCode).toBe(404);
  });
});
