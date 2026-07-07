const WINDOW_MS = 60_000;

export interface RateLimitVerdict {
  allowed: boolean;
  retryAfterSeconds: number;
}

interface WindowEntry {
  window: number;
  count: number;
}

export function createRateLimiter(now: () => number = Date.now) {
  const counters = new Map<string, WindowEntry>();

  return {
    check(keyId: string, limitPerMinute: number): RateLimitVerdict {
      if (limitPerMinute <= 0) {
        return { allowed: true, retryAfterSeconds: 0 };
      }

      const nowMs = now();
      const window = Math.floor(nowMs / WINDOW_MS);
      const entry = counters.get(keyId);
      const count = entry && entry.window === window ? entry.count + 1 : 1;
      counters.set(keyId, { window, count });

      if (count <= limitPerMinute) {
        return { allowed: true, retryAfterSeconds: 0 };
      }

      const retryAfterSeconds = Math.max(1, Math.ceil(((window + 1) * WINDOW_MS - nowMs) / 1000));
      return { allowed: false, retryAfterSeconds };
    },
  };
}

export type RateLimiter = ReturnType<typeof createRateLimiter>;
