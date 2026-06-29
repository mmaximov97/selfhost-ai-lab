import type { FastifyServerOptions } from "fastify";

export const logger = {
  level: process.env.LOG_LEVEL ?? "info",
  redact: ["req.headers.authorization", "authorization", "apiKey", "key"],
} satisfies NonNullable<FastifyServerOptions["logger"]>;
