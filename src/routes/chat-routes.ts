import type { FastifyInstance, FastifyReply } from "fastify";
import type { ModelManagerClient } from "../clients/model-manager-client.js";
import { Readable, Transform } from "node:stream";
import type { ReadableStream as WebReadableStream } from "node:stream/web";
import { StringDecoder } from "node:string_decoder";
import { z } from "zod";
import { requireScope } from "../auth/auth-plugin.js";
import { LlamaClient } from "../clients/llama-client.js";
import { ApiError, statusCodeOf } from "../errors.js";
import { createQueuedJob } from "../jobs/job-service.js";
import {
  requireModelCapability,
  requiresJsonSchemaCapability,
  requiresToolsCapability,
} from "../models/model-registry.js";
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

function parseChatRequest(body: unknown): z.infer<typeof chatRequestSchema> {
  const parsed = chatRequestSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError("Invalid chat completion request", 400, "invalid_request");
  }

  return parsed.data;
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

const STREAM_LEASE_TTL_MS = 120_000;
const STREAM_RETRY_AFTER_S = 10;

/** Hold llama for the length of a stream. The lease call waits while the model
 *  manager loads llama, so a stream simply starts later; if the GPU can't be had
 *  (503) the client gets Retry-After rather than a job it can't read.
 *  Returns an idempotent release. */
async function acquireStreamLease(
  modelManager: ModelManagerClient,
  reply: FastifyReply,
): Promise<() => void> {
  let leaseId: string;
  try {
    ({ leaseId } = await modelManager.lease("llama", "chat", STREAM_LEASE_TTL_MS));
  } catch (error) {
    if (statusCodeOf(error) === 503) reply.header("retry-after", String(STREAM_RETRY_AFTER_S));
    throw error;
  }
  const heartbeat = setInterval(() => {
    void modelManager.renewLease(leaseId, STREAM_LEASE_TTL_MS).catch(() => {});
  }, STREAM_LEASE_TTL_MS / 2);
  heartbeat.unref?.();
  let released = false;
  return () => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    void modelManager.releaseLease(leaseId);
  };
}

export async function registerChatRoutes(app: FastifyInstance) {
  const llama = new LlamaClient(app.config.llamaBaseUrl);

  app.post("/v1/chat/completions", async (request, reply) => {
    const apiKey = requireScope(request, "chat");
    const started = Date.now();
    const parsed = parseChatRequest(request.body);

    // Fast-path: llama active and nothing waiting → proceed synchronously
    // Slow-path: enqueue as async job
    // Streaming clients can't read a 202 job envelope (they retry, and each retry
    // queues one more job), so they never take the slow path: they wait for llama
    // under a lease below instead.
    const wantsStream = parsed.stream === true;
    if (app.modelManager && app.jobQueue && !wantsStream) {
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
          apiKey.id,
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

    const releaseStreamLease = wantsStream && app.modelManager
      ? await acquireStreamLease(app.modelManager, reply)
      : () => {};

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
        // "close" also fires when the client hangs up mid-stream.
        stream.once("close", releaseStreamLease);
        return reply
          .header("content-type", backendResult.contentType)
          .header("cache-control", "no-cache")
          .send(stream);
      }

      releaseStreamLease();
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
      releaseStreamLease();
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
