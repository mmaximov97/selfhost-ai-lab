import { Queue } from "bullmq";
import type { createRepositories, JobType } from "../db/repositories.js";

export interface JobQueuePayload {
  jobId: string;
  type: JobType;
}

export interface JobQueue {
  add(
    name: string,
    data: JobQueuePayload,
    options: { jobId: string; removeOnComplete: number; removeOnFail: number; attempts: number; backoff: { type: string; delay: number } },
  ): Promise<unknown>;
  getWaitingCount(): Promise<number>;
}

export function createJobQueue(redisUrl: string) {
  return new Queue<JobQueuePayload>("ai-lab-jobs", { connection: { url: redisUrl } });
}

export async function createQueuedJob(
  repos: ReturnType<typeof createRepositories>,
  queue: JobQueue | null,
  projectId: string,
  type: JobType,
  request: unknown,
) {
  const job = repos.jobs.create(projectId, type, request);
  if (queue) {
    try {
      await queue.add(type, { jobId: job.id, type }, {
        jobId: job.id,
        removeOnComplete: 100,
        removeOnFail: 100,
        attempts: 3,
        backoff: { type: "exponential", delay: 5000 },
      });
    } catch (error) {
      repos.jobs.markFailed(
        job.id,
        `Failed to enqueue job: ${error instanceof Error ? error.message : String(error)}`,
      );
      return repos.jobs.find(job.id) ?? job;
    }
  }
  return job;
}
