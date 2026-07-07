import Fastify from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { ApiError, errorHandler } from "../src/errors.js";

describe("ApiError headers", () => {
  let app: ReturnType<typeof Fastify> | undefined;

  afterEach(async () => {
    await app?.close();
    app = undefined;
  });

  it("applies ApiError headers to the reply", async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    app.get("/boom", async () => {
      throw new ApiError("Rate limit exceeded", 429, "rate_limited", "rate_limit_error", {
        "retry-after": "42",
      });
    });

    const res = await app.inject({ method: "GET", url: "/boom" });

    expect(res.statusCode).toBe(429);
    expect(res.headers["retry-after"]).toBe("42");
    expect(res.json()).toMatchObject({
      error: { code: "rate_limited", type: "rate_limit_error" },
    });
  });

  it("sends errors without headers unchanged", async () => {
    app = Fastify({ logger: false });
    app.setErrorHandler(errorHandler);
    app.get("/boom", async () => {
      throw new ApiError("Nope", 403, "forbidden");
    });

    const res = await app.inject({ method: "GET", url: "/boom" });

    expect(res.statusCode).toBe(403);
    expect(res.headers["retry-after"]).toBeUndefined();
    expect(res.json()).toMatchObject({ error: { code: "forbidden" } });
  });
});
