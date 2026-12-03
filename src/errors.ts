import type { FastifyError, FastifyReply, FastifyRequest } from "fastify";

export type ErrorCode =
  | "route_not_found"
  | "invalid_request"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "rate_limited"
  | "backend_unavailable"
  | "backend_timeout"
  | "backend_bad_response"
  | "no_speech_detected"
  | "unsupported_capability"
  | "job_not_complete"
  | "job_not_cancellable"
  | "no_file_output"
  | "internal_error";

export class ApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode: number,
    public readonly code: ErrorCode,
    public readonly type = "invalid_request_error",
    public readonly headers?: Record<string, string>,
  ) {
    super(message);
  }
}

/** The HTTP status an error should be reported as in usage_events.
 *
 *  Backend clients throw `ApiError` with the status they got; anything else is
 *  an internal failure. Used by the routes and by the worker, which has to put
 *  the same number on a job that died halfway. */
export function statusCodeOf(error: unknown): number {
  if (error instanceof Error && "statusCode" in error) {
    const statusCode = Number((error as { statusCode: unknown }).statusCode);
    if (Number.isInteger(statusCode) && statusCode >= 400) return statusCode;
  }

  return 500;
}

export function sendApiError(reply: FastifyReply, err: ApiError) {
  if (err.headers) {
    reply.headers(err.headers);
  }
  return reply.status(err.statusCode).send({
    error: {
      message: err.message,
      type: err.type,
      code: err.code,
    },
  });
}

export function errorHandler(
  error: FastifyError,
  request: FastifyRequest,
  reply: FastifyReply,
) {
  if (error instanceof ApiError) {
    return sendApiError(reply, error);
  }

  const status = error.statusCode && error.statusCode >= 400 ? error.statusCode : 500;
  if (status >= 500) {
    request.log.error({ err: error }, "unhandled error");
  }
  return reply.status(status).send({
    error: {
      message: status === 500 ? "Internal server error" : error.message,
      type: status === 500 ? "server_error" : "invalid_request_error",
      code: status === 500 ? "internal_error" : "invalid_request",
    },
  });
}

/**
 * Output a processor produced before failing terminally, carried on the error itself.
 *
 * A job is finalized in exactly one place (the processor's catch in jobs/worker.ts), so a
 * partial result salvaged deep inside a loop has no other way to reach markFailed without
 * every intermediate frame learning about it. A well-known symbol keeps it off the error's
 * enumerable surface, where it would otherwise show up in logged error objects.
 */
const PARTIAL_RESULT = Symbol.for("ai-lab.partial-result");

export function attachPartialResult<E>(err: E, result: unknown): E {
  if (err !== null && typeof err === "object") {
    Object.defineProperty(err, PARTIAL_RESULT, {
      value: result,
      enumerable: false,
      configurable: true,
    });
  }
  return err;
}

export function partialResultOf(err: unknown): unknown {
  if (err !== null && typeof err === "object" && PARTIAL_RESULT in err) {
    return (err as Record<symbol, unknown>)[PARTIAL_RESULT];
  }
  return undefined;
}
