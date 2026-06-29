import type { FastifyInstance } from "fastify";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { requireScope } from "../auth/auth-plugin.js";
import { LlamaClient } from "../clients/llama-client.js";
import { ApiError } from "../errors.js";
import { createQueuedJob } from "../jobs/job-service.js";
import { requireModelCapability } from "../models/model-registry.js";
import { recordUsage } from "../usage/usage-service.js";

const chatRequestSchema = z
  .object({
    model: z.string().min(1),
    messages: z.array(z.record(z.unknown())),
    stream: z.boolean().optional(),
    tools: z.array(z.unknown()).optional(),
    tool_choice: z.unknown().optional(),
    response_format: z.unknown().optional(),
  })
  .passthrough();

function statusCodeOf(error: unknown): number {
  if (error instanceof Error && "statusCode" in error) {
    const statusCode = Number((error as { statusCode: unknown }).statusCode);
    if (Number.isInteger(statusCode) && statusCode >= 400) return statusCode;
  }

  return 500;
}

function parseChatRequest(body: unknown): z.infer<typeof chatRequestSchema> {
  const parsed = chatRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError("Invalid chat completion request", 400, "invalid_request");
  }

  return parsed.data;
}

function requiresToolsCapability(parsed: z.infer<typeof chatRequestSchema>): boolean {
  return Array.isArray(parsed.tools) && parsed.tools.length > 0;
}

function requiresJsonSchemaCapability(parsed: z.infer<typeof chatRequestSchema>): boolean {
  const responseFormat = parsed.response_format;
  return (
    !!responseFormat &&
    (typeof responseFormat !== "object" ||
      responseFormat === null ||
      !("type" in responseFormat) ||
      responseFormat.type !== "text")
  );
}

function modelRewriteStream(backendModel: string, publicModel: string): Transform {
  const decoder = new StringDecoder("utf8");
  let buffer = "";

  const rewriteFrame = (frame: string): string => {
    const lines = frame.split(/\r?\n/);
    return lines
      .map((line) => {
        if (!line.startsWith("data:")) return line;

        const prefix = line.match(/^data:\s*/)?.[0] ?? "data: ";
        const data = line.slice(prefix.length);
        if (data === "[DONE]") return line;

        try {
          const parsed = JSON.parse(data) as { model?: unknown };
          if (parsed.model === backendModel) {
            parsed.model = publicModel;
          }
          return `${prefix}${JSON.stringify(parsed)}`;
        } catch {
          return line;
        }
      })
      .join("\n");
  };

  return new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      buffer += decoder.write(chunk);
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      callback(null, frames.map(rewriteFrame).join("\n\n") + (frames.length ? "\n\n" : ""));
    },
    flush(callback) {
      buffer += decoder.end();
      callback(null, buffer ? rewriteFrame(buffer) : "");
    },
  });
}

function toModelRewritingNodeStream(
  body: ReadableStream<Uint8Array>,
  backendModel: string,
  publicModel: string,
) {
  const source = Readable.fromWeb(body as unknown as WebReadableStream<Uint8Array>);
  const rewritten = modelRewriteStream(backendModel, publicModel);
  source.on("error", (error) => rewritten.destroy(error));
  return source.pipe(rewritten);
}

export async function registerChatRoutes(app: FastifyInstance) {
  const llama = new LlamaClient(app.config.llamaBaseUrl);

  app.post("/v1/chat/completions", async (request, reply) => {
    const apiKey = requireScope(request, "chat");
    const started = Date.now();
    const parsed = parseChatRequest(request.body);

    // Fast-path: llama active and nothing waiting → proceed synchronously
    // Slow-path: enqueue as async job
    if (app.modelManager && app.jobQueue) {
      const [mmStatus, waitingCount] = await Promise.all([
        app.modelManager.status(),
        app.jobQueue.getWaitingCount(),
      ]);
      const llamaActive = mmStatus.active_backends.includes("llama");
      if (!llamaActive || waitingCount > 0) {
        const job = await createQueuedJob(
          app.repos,
          app.jobQueue,
          apiKey.projectId,
          "chat.completion",
          request.body,
        );
        return reply.status(202).send({
          id: job.id,
          object: "job",
          type: job.type,
          status: job.status,
          result: job.result,
          error: job.error,
          created_at: job.createdAt,
          started_at: job.startedAt,
          finished_at: job.finishedAt,
        });
      }
    }
    // Fall through to existing sync handler
    const alias = requireModelCapability(app.repos.modelAliases.find(parsed.model), "chat");
    if (requiresToolsCapability(parsed)) {
      requireModelCapability(alias, "tools");
    }
    if (requiresJsonSchemaCapability(parsed)) {
      requireModelCapability(alias, "json_schema");
    }

    try {
      const backendResult = await llama.chatCompletions({
        ...parsed,
        model: alias.backendModel,
      });

      if (backendResult.type === "stream") {
        const stream = toModelRewritingNodeStream(
          backendResult.body,
          alias.backendModel,
          alias.publicName,
        );
        let usageRecorded = false;
        const recordStreamUsage = (statusCode: number) => {
          if (usageRecorded) return;
          usageRecorded = true;
          recordUsage(app.repos, {
            projectId: apiKey.projectId,
            apiKeyId: apiKey.id,
            endpoint: "/v1/chat/completions",
            model: alias.publicName,
            durationMs: Date.now() - started,
            statusCode,
          });
        };
        stream.once("end", () => recordStreamUsage(200));
        stream.once("error", () => recordStreamUsage(502));
        return reply
          .header("content-type", backendResult.contentType)
          .header("cache-control", "no-cache")
          .send(stream);
      }

      const backendResponse = backendResult.data;
      const response = { ...backendResponse, model: alias.publicName };

      recordUsage(app.repos, {
        projectId: apiKey.projectId,
        apiKeyId: apiKey.id,
        endpoint: "/v1/chat/completions",
        model: alias.publicName,
        inputTokens: backendResponse.usage?.prompt_tokens ?? null,
        outputTokens: backendResponse.usage?.completion_tokens ?? null,
        durationMs: Date.now() - started,
        statusCode: 200,
      });

      return response;
    } catch (error) {
      recordUsage(app.repos, {
        projectId: apiKey.projectId,
        apiKeyId: apiKey.id,
        endpoint: "/v1/chat/completions",
        model: alias.publicName,
        durationMs: Date.now() - started,
        statusCode: statusCodeOf(error),
      });
      throw error;
    }
  });
}
