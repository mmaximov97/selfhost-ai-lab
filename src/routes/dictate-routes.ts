import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireScope } from "../auth/auth-plugin.js";
import { S1MiniClient } from "../clients/s1mini-client.js";
import { WhisperClient } from "../clients/whisper-client.js";
import { ApiError, statusCodeOf } from "../errors.js";
import { recordUsage } from "../usage/usage-service.js";
import { readMultipartForm } from "./multipart.js";

const DEFAULT_FAST_MODEL = "Systran/faster-whisper-small";

const cleanTextSchema = z.object({
  text: z.string().min(1),
});

export async function registerDictateRoutes(app: FastifyInstance) {
  const whisper = new WhisperClient(app.config.whisperBaseUrl);
  const s1mini = new S1MiniClient(app.config.s1MiniBaseUrl);

  app.post("/v1/dictate", async (request) => {
    const apiKey = requireScope(request, "stt");
    const started = Date.now();

    if (app.modelManager) {
      const mmStatus = await app.modelManager.status();
      if (!mmStatus.active_backends.includes("speaches")) {
        throw new ApiError("STT backend is not active", 503, "backend_unavailable");
      }
    }

    const { form, fields } = await readMultipartForm(request);
    if (!form.has("file")) {
      throw new ApiError("No audio file provided", 400, "invalid_request");
    }
    const model = fields.get("model") ?? DEFAULT_FAST_MODEL;
    form.set("model", model);

    try {
      const transcribeResult = await whisper.transcribe(form);
      let text = transcribeResult.text;

      if (text.trim().length > 0) {
        try {
          text = await s1mini.clean(text);
        } catch (cleanupError) {
          request.log.warn({ err: cleanupError }, "s1-mini cleanup failed, returning raw transcript");
        }
      }

      recordUsage(app.repos, {
        projectId: apiKey.projectId,
        apiKeyId: apiKey.id,
        endpoint: "/v1/dictate",
        model,
        durationMs: Date.now() - started,
        statusCode: 200,
      });
      return { text };
    } catch (error) {
      recordUsage(app.repos, {
        projectId: apiKey.projectId,
        apiKeyId: apiKey.id,
        endpoint: "/v1/dictate",
        model,
        durationMs: Date.now() - started,
        statusCode: statusCodeOf(error),
      });
      throw error;
    }
  });

  app.post("/v1/dictate/clean", async (request) => {
    const apiKey = requireScope(request, "stt");
    const started = Date.now();

    const parsed = cleanTextSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError("Invalid request: text is required", 400, "invalid_request");
    }

    try {
      const text = await s1mini.clean(parsed.data.text);
      recordUsage(app.repos, {
        projectId: apiKey.projectId,
        apiKeyId: apiKey.id,
        endpoint: "/v1/dictate/clean",
        model: "s1-mini",
        durationMs: Date.now() - started,
        statusCode: 200,
      });
      return { text };
    } catch (error) {
      recordUsage(app.repos, {
        projectId: apiKey.projectId,
        apiKeyId: apiKey.id,
        endpoint: "/v1/dictate/clean",
        model: "s1-mini",
        durationMs: Date.now() - started,
        statusCode: statusCodeOf(error),
      });
      throw error;
    }
  });
}
