import { Redis } from "ioredis";

/**
 * Cancellation crosses a process boundary: the gateway and the worker are
 * separate services (docker-compose.yml), so an AbortController held in the
 * HTTP handler is unreachable from the code doing the work. Redis is the only
 * channel both already hold open, and pub/sub delivers immediately — a flag in
 * SQLite would need the worker to poll for it.
 */
export const CANCEL_CHANNEL = "ai-lab-jobs:cancel";

export interface CancelPublisher {
  publish(jobId: string): Promise<void>;
}

export function createCancelPublisher(redisUrl: string): CancelPublisher & { close(): Promise<void> } {
  const redis = new Redis(redisUrl);
  // Without a listener, ioredis's default behavior on a connection error is to throw
  // it as an uncaught exception (EventEmitter's rule for an "error" event with no
  // handler) — turning a transient Redis blip into a process crash instead of the
  // reconnect-and-retry ioredis is already set up to do.
  redis.on("error", (err) => {
    console.warn({ err }, "cancel publisher redis connection error");
  });
  return {
    async publish(jobId: string) {
      await redis.publish(CANCEL_CHANNEL, jobId);
    },
    async close() {
      await redis.quit();
    },
  };
}

/**
 * Subscribe to cancellations. A dedicated connection, because a subscribed
 * ioredis client accepts no other commands — and BullMQ's own connection is
 * busy being a queue.
 */
export function subscribeToCancellations(
  redisUrl: string,
  onCancel: (jobId: string) => void,
): { close(): Promise<void> } {
  const redis = new Redis(redisUrl);
  // Same reasoning as the publisher: an unhandled "error" event is a crash, not a
  // log line, under Node's default EventEmitter behavior.
  redis.on("error", (err) => {
    console.warn({ err }, "cancel subscriber redis connection error");
  });
  // `subscribe()` returns a promise that rejects if the command can never be sent —
  // after ioredis exhausts its reconnect attempts, it flushes queued commands by
  // rejecting them with MaxRetriesPerRequestError. Discarding that promise with a
  // bare `void` leaves it unhandled, and Node's default for an unhandled rejection
  // is to terminate the process: a genuine Redis outage would crash-loop the worker
  // instead of leaving it idle, waiting the way BullMQ's own connection already does.
  redis.subscribe(CANCEL_CHANNEL).catch((err) => {
    console.warn({ err }, "failed to subscribe to job cancellations");
  });
  redis.on("message", (channel, message) => {
    if (channel === CANCEL_CHANNEL) onCancel(message);
  });
  return {
    async close() {
      await redis.quit();
    },
  };
}
