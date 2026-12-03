import { Queue } from "bullmq";
import type { createRepositories, JobType } from "../db/repositories.js";

export interface JobQueuePayload {
  jobId: string;
  type: JobType;
  /** The key that asked for the work, carried so the worker can attribute the
   *  usage row it writes when the job finishes: `usage_events.api_key_id` is a
   *  NOT NULL foreign key and the `jobs` table has no column for it.
   *
   *  Optional because messages already queued when this shipped carry no key —
   *  those jobs run normally and simply go unattributed. */
  apiKeyId?: string;
}

export interface JobQueue {
  add(
    name: string,
    data: JobQueuePayload,
    options: { jobId: string; removeOnComplete: number; removeOnFail: number; attempts: number; backoff: { type: string; delay: number } },
  ): Promise<unknown>;
  getWaitingCount(): Promise<number>;
  /**
   * Optional so the queue mocks in the existing tests keep type-checking. Real
   * BullMQ queues always have it; a queue without it simply cannot drop a
   * waiting job, and the route falls back to marking the row.
   */
  getJob?(id: string): Promise<{ remove(): Promise<void> } | undefined>;
}

export function createJobQueue(redisUrl: string) {
  return new Queue<JobQueuePayload>("ai-lab-jobs", { connection: { url: redisUrl } });
}

export async function createQueuedJob(
  repos: ReturnType<typeof createRepositories>,
  queue: JobQueue | null,
  projectId: string,
  apiKeyId: string,
  type: JobType,
  request: unknown,
) {
  const job = repos.jobs.create(projectId, type, request);
  if (queue) {
    try {
      await queue.add(type, { jobId: job.id, type, apiKeyId }, {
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
