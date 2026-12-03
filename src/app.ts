import cors from "@fastify/cors";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import fastify from "fastify";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { authPlugin } from "./auth/auth-plugin.js";
import type { AppConfig } from "./config.js";
import { createDatabase } from "./db/database.js";
import { createRepositories } from "./db/repositories.js";
import { ApiError, errorHandler } from "./errors.js";
import type { CancelPublisher } from "./jobs/cancel-channel.js";
import type { JobQueue } from "./jobs/job-service.js";
import { ModelManagerClient } from "./clients/model-manager-client.js";
import { logger } from "./logger.js";
import { httpDuration, httpRequests, registry } from "./metrics.js";
import { newRequestId } from "./request-context.js";
import { registerAudioRoutes } from "./routes/audio-routes.js";
import { registerChatRoutes } from "./routes/chat-routes.js";
import { registerDictateRoutes } from "./routes/dictate-routes.js";
import { registerHealthRoutes } from "./routes/health-routes.js";
import { registerJobRoutes } from "./routes/job-routes.js";
import { registerModelRoutes } from "./routes/model-routes.js";
import { registerVoiceProfileRoutes } from "./routes/voice-profile-routes.js";

export const SYNC_AUDIO_UPLOAD_FILE_LIMIT_BYTES = 16 * 1024 * 1024;

export interface BuildAppOptions {
  config: AppConfig;
  jobQueue?: JobQueue;
  logger?: false;
  modelManager?: ModelManagerClient;
  cancelPublisher?: CancelPublisher;
}

export async function buildApp(options: BuildAppOptions) {
  const app = fastify({
    logger: options.logger ?? logger,
    requestIdHeader: false,
    genReqId: (request) => {
      const incoming = request.headers["x-request-id"];
      if (typeof incoming === "string" && incoming.trim() !== "") return incoming;
      return newRequestId();
    },
  });
  const db = createDatabase(options.config.databasePath);
  const repos = createRepositories(db);

  app.decorate("config", options.config);
  app.decorate("db", db);
  app.decorate("jobQueue", options.jobQueue ?? null);
  app.decorate("modelManager", options.modelManager ?? null);
  app.decorate("cancelPublisher", options.cancelPublisher ?? null);
  app.decorate("repos", repos);

  app.addHook("onClose", async () => {
    db.close();
  });

  await app.register(cors, { origin: true });
  await app.register(multipart, {
    // The sync STT route buffers files while building backend FormData. Long audio belongs on async jobs.
    limits: { fileSize: SYNC_AUDIO_UPLOAD_FILE_LIMIT_BYTES },
  });

  app.addHook("onRequest", async (request, reply) => {
    request.startTime = Date.now();
    reply.header("x-request-id", request.id);
  });

  await registerHealthRoutes(app);
  app.get("/metrics", async (_request, reply) => {
    reply.header("content-type", registry.contentType);
    return registry.metrics();
  });

  await app.register(authPlugin);
  await registerModelRoutes(app);
  await registerChatRoutes(app);
  await registerAudioRoutes(app);
  await registerDictateRoutes(app);
  await registerJobRoutes(app);
  if (options.config.voiceCloneEnabled) {
    await registerVoiceProfileRoutes(app);
  }

  app.addHook("onResponse", async (request, reply) => {
    const route = request.routeOptions.url ?? "__unmatched__";
    const status = String(reply.statusCode);
    httpRequests.inc({ method: request.method, route, status });
    if (typeof request.startTime === "number") {
      httpDuration.observe({ method: request.method, route, status }, Date.now() - request.startTime);
    }
  });

  app.get("/docs", (_request, reply) => reply.redirect("/docs/", 301));

  app.setNotFoundHandler((_request, _reply) => {
    throw new ApiError("Route not found", 404, "route_not_found");
  });
  app.setErrorHandler(errorHandler);

  const moduleDir = dirname(fileURLToPath(import.meta.url));
  await app.register(fastifyStatic, {
    root: [join(moduleDir, "docs-site"), join(process.cwd(), "docs-site")],
    prefix: "/docs/",
  });

  return app;
}
