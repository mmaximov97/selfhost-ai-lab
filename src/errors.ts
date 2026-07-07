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
  | "unsupported_capability"
  | "job_not_complete"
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
