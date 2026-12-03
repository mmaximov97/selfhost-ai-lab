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
      apiKey.id,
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

  /**
   * Cancel a job.
   *
   * Split by status because the two cases are genuinely different work: a
   * waiting job can simply be pulled out of BullMQ, while a running one is
   * mid-await inside another container and can only be asked to stop.
   *
   * The row is marked in both cases, and it is marked FIRST for the running
   * case: the row is what the consumer polls, and a published signal whose row
   * still says "running" would read as "the cancel did nothing".
   *
   * The branch below uses `previousStatus` from `markCancelled`'s own atomic
   * read, not `job.status` from the `find()` above — the worker is a separate
   * process and can call `markRunning` between that `find()` and this call.
   * Branching on the stale read would silently skip the publish for a job that
   * is actually running by the time this executes.
   *
   * Honest scope: the publish above only actually stops something for
   * `audio.transcription` — that is the one job type whose processor threads
   * the cancellation signal into its backend calls (src/jobs/worker.ts). For
   * `chat.completion`, `audio.speech` and `voice.clone.speech`,
   * this answers 202 and the row moves to `cancelled`, but
   * the in-flight backend request is not aborted; the attempt runs to its own
   * completion and its result or failure lands on an already-cancelled row
   * (harmless — `markSucceeded`/`markFailed` both refuse to overwrite it) — the
   * GPU is not freed early. Threading the signal into those clients is a
   * separate change, not done here.
   */
  app.delete("/v1/jobs/:id", async (request, reply) => {
    const apiKey = requireAuthenticated(request);
    const { id } = request.params as { id: string };
    const job = app.repos.jobs.find(id);
    if (!job) throw new ApiError("Job not found", 404, "not_found");
    if (job.projectId !== apiKey.projectId && !apiKey.scopes.includes("admin")) {
      throw new ApiError("Cannot cancel another project's job", 403, "forbidden");
    }

    const outcome = app.repos.jobs.markCancelled(id);
    if (!outcome.cancelled) {
      throw new ApiError(
        `Job is already finished (status: ${outcome.previousStatus ?? job.status})`,
        409,
        "job_not_cancellable",
      );
    }

    if (outcome.previousStatus === "running") {
      // Best effort in both senses: if the worker is not listening, or if
      // publish itself fails (Redis down), the row is still cancelled and the
      // job dies on its own timeout instead of on our signal. The row is
      // already committed by this point, so an infrastructure failure here
      // must not turn a successful cancellation into a 500.
      try {
        await app.cancelPublisher?.publish(id);
        // A "running" row does not mean an active worker attempt: recordFailedAttempt
        // deliberately leaves the row `running` between backoff attempts, so this can
        // just as well be a job sitting in BullMQ's delayed/wait set waiting out a
        // retry. remove() succeeds on that — killing the retry at its source, which
        // publish() alone cannot do since nothing is registered to receive it yet. On
        // a genuinely active job, BullMQ holds the lock and remove() throws "locked by
        // another worker" — caught and swallowed here exactly like a publish failure.
        const queued = await app.jobQueue?.getJob?.(id);
        await queued?.remove();
      } catch (err) {
        app.log.warn({ err, jobId: id }, "failed to fully cancel a running job (publish and/or queue removal)");
      }
      return reply.status(202).send(jobToResponse(app.repos.jobs.find(id)!));
    }

    // A queued job may have already left BullMQ (removed, lost, or never
    // enqueued because no queue was configured). Not an error: the row is the
    // contract, and it now says cancelled — same tolerance for a queue failure
    // here as for the publish above.
    try {
      const queued = await app.jobQueue?.getJob?.(id);
      await queued?.remove();
    } catch (err) {
      app.log.warn({ err, jobId: id }, "failed to remove job from queue");
    }
    return reply.status(200).send(jobToResponse(app.repos.jobs.find(id)!));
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
