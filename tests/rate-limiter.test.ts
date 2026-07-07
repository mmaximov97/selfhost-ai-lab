import { describe, expect, it } from "vitest";
import { createRateLimiter } from "../src/auth/rate-limiter.js";

describe("rate limiter", () => {
  it("allows requests up to the limit and rejects the next one", () => {
    const limiter = createRateLimiter(() => 0);

    expect(limiter.check("key_a", 2)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.check("key_a", 2)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.check("key_a", 2)).toMatchObject({ allowed: false });
  });

  it("treats limit 0 as unlimited", () => {
    const limiter = createRateLimiter(() => 0);

    for (let i = 0; i < 500; i += 1) {
      expect(limiter.check("key_a", 0).allowed).toBe(true);
    }
  });

  it("reports seconds remaining in the window as retryAfterSeconds", () => {
    // 15s into the current minute window
    const limiter = createRateLimiter(() => 15_000);

    limiter.check("key_a", 1);
    expect(limiter.check("key_a", 1)).toEqual({ allowed: false, retryAfterSeconds: 45 });
  });

  it("resets the counter when the window rolls over", () => {
    let nowMs = 0;
    const limiter = createRateLimiter(() => nowMs);

    limiter.check("key_a", 1);
    expect(limiter.check("key_a", 1).allowed).toBe(false);

    nowMs = 60_000; // next minute window
    expect(limiter.check("key_a", 1).allowed).toBe(true);
  });

  it("tracks keys independently", () => {
    const limiter = createRateLimiter(() => 0);

    limiter.check("key_a", 1);
    expect(limiter.check("key_a", 1).allowed).toBe(false);
    expect(limiter.check("key_b", 1).allowed).toBe(true);
  });
});
