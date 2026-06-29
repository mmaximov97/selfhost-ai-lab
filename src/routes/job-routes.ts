import { createReadStream } from "node:fs";
import fs from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { requireAuthenticated, requireScope } from "../auth/auth-plugin.js";
import type { JobRecord, JobType, Scope } from "../db/repositories.js";
import { ApiError } from "../errors.js";
import { createQueuedJob } from "../jobs/job-service.js";
import { jobCreateSchema } from "../jobs/job-types.js";

const jobScopes: Record<JobType, Scope> = {
  "chat.completion": "chat",
  "audio.transcription": "stt",
  "audio.speech": "tts",
  "voice.clone.speech": "voice_clone",
};

export async function registerJobRoutes(app: FastifyInstance) {
  app.post("/v1/jobs", async (request, reply) => {
    const parsed = jobCreateSchema.safeParse(request.body);
    if (!parsed.success) {
      throw new ApiError("Invalid job request", 400, "invalid_request");
    }

    const apiKey = requireScope(request, jobScopes[parsed.data.type]);
    const job = await createQueuedJob(
      app.repos,
      app.jobQueue,
      apiKey.projectId,
      parsed.data.type,
      parsed.data.request,
    );

    return reply.status(202).send(jobToResponse(job));
  });

  app.get("/v1/jobs/:id", async (request) => {
    const apiKey = requireAuthenticated(request);
    const { id } = request.params as { id: string };
    const job = app.repos.jobs.find(id);
    if (!job) throw new ApiError("Job not found", 404, "not_found");
    if (job.projectId !== apiKey.projectId && !apiKey.scopes.includes("admin")) {
      throw new ApiError("Cannot read another project's job", 403, "forbidden");
    }

    return jobToResponse(job);
  });

  app.get("/v1/jobs/:id/output", async (request, reply) => {
    const apiKey = requireAuthenticated(request);
    const { id } = request.params as { id: string };
    const job = app.repos.jobs.find(id);

    if (!job) throw new ApiError("Job not found", 404, "not_found");
    if (job.projectId !== apiKey.projectId && !apiKey.scopes.includes("admin")) {
      throw new ApiError("Cannot read another project's job", 403, "forbidden");
    }
    if (job.status !== "succeeded") {
      throw new ApiError(
        `Job is not yet succeeded (status: ${job.status})`,
        409,
        "job_not_complete",
      );
    }
    if (job.type !== "voice.clone.speech" && job.type !== "audio.speech") {
      throw new ApiError("This job type has no file output", 422, "no_file_output");
    }

    const result = job.result as { audio_path: string; content_type: string };
    if (!result?.audio_path) {
      throw new ApiError("Job result has no audio_path", 500, "internal_error");
    }

    try {
      await fs.access(result.audio_path);
    } catch {
      throw new ApiError("Audio file not found on server", 404, "not_found");
    }

    reply.header("content-type", result.content_type ?? "audio/wav");
    reply.header("content-disposition", `attachment; filename="${id}.wav"`);
    return reply.send(createReadStream(result.audio_path));
  });
}

function jobToResponse(job: JobRecord) {
  return {
    id: job.id,
    object: "job",
    type: job.type,
    status: job.status,
    result: job.result,
    error: job.error,
    created_at: job.createdAt,
    started_at: job.startedAt,
    finished_at: job.finishedAt,
  };
}
