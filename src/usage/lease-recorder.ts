import type { LeaseEvent } from "../clients/model-manager-client.js";
import type { createRepositories } from "../db/repositories.js";

type Repositories = ReturnType<typeof createRepositories>;

/** Just enough of a logger for the one warning this module emits — pino's
 *  `app.log` and the worker's `console` both satisfy it. */
export interface LeaseRecorderLog {
  warn(details: unknown, message: string): void;
}

/**
 * Bridges `ModelManagerClient`'s recorder hook to the `lease_events` table.
 *
 * The client stays a pure HTTP client with no database of its own, so the write
 * is wired here, where the repositories live — in the gateway and in the worker.
 *
 * Never throws: it runs in `withLease`'s `finally`, on the way out of work that
 * already succeeded. Losing a statistics row must not lose the job that produced it.
 */
export function makeLeaseRecorder(repos: Repositories, log: LeaseRecorderLog) {
  return (event: LeaseEvent): void => {
    try {
      repos.leaseEvents.create(event);
    } catch (err) {
      log.warn({ err, backend: event.backend, jobId: event.jobId }, "failed to record lease event");
    }
  };
}
