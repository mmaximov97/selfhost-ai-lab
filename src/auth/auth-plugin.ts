import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import fp from "fastify-plugin";
import { ApiError } from "../errors.js";
import type { ApiKeyRecord, Scope } from "../db/repositories.js";
import { apiKeyPrefix, verifyApiKey } from "./api-keys.js";
import { createRateLimiter } from "./rate-limiter.js";

const publicPaths = new Set(["/healthz", "/readyz", "/metrics"]);

function isPublicPath(path: string): boolean {
  return publicPaths.has(path) || path === "/docs" || path.startsWith("/docs/");
}

function requestPath(url: string): string {
  return url.split("?", 1)[0] ?? url;
}

function bearerToken(authorization: string | undefined): string {
  if (!authorization) return "";

  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  return match?.[1]?.trim() ?? "";
}

function unauthorized(): ApiError {
  return new ApiError("Unauthorized", 401, "unauthorized");
}

export function requireAuthenticated(request: FastifyRequest): ApiKeyRecord {
  const record = request.apiKeyRecord;
  if (!record) {
    throw unauthorized();
  }

  return record;
}

export function requireScope(request: FastifyRequest, scope: Scope): ApiKeyRecord {
  const record = requireAuthenticated(request);
  if (record.scopes.includes("admin") || record.scopes.includes(scope)) {
    return record;
  }

  throw new ApiError(`API key lacks required scope: ${scope}`, 403, "forbidden");
}

const authPluginImpl: FastifyPluginAsync = async (app) => {
  const rateLimiter = createRateLimiter();

  app.addHook("onRequest", async (request) => {
    if (isPublicPath(requestPath(request.url))) {
      return;
    }

    const plaintext = bearerToken(request.headers.authorization);
    const prefix = apiKeyPrefix(plaintext);
    if (!prefix) {
      throw unauthorized();
    }

    const record = app.repos.apiKeys.findByPrefix(prefix);
    if (!record || record.revokedAt || !verifyApiKey(plaintext, record.keyHash)) {
      throw unauthorized();
    }

    const verdict = rateLimiter.check(record.id, record.rateLimitPerMinute);
    if (!verdict.allowed) {
      throw new ApiError(
        "Rate limit exceeded for this API key",
        429,
        "rate_limited",
        "rate_limit_error",
        { "retry-after": String(verdict.retryAfterSeconds) },
      );
    }

    app.repos.apiKeys.touch(record.id);
    request.apiKeyRecord = record;
  });
};

export const authPlugin = fp(authPluginImpl, {
  name: "api-key-auth",
});
