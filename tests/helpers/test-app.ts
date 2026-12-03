import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { ModelManagerClient } from "../../src/clients/model-manager-client.js";
import type { CancelPublisher } from "../../src/jobs/cancel-channel.js";
import type { JobQueue } from "../../src/jobs/job-service.js";

export async function makeTestApp(options?: {
  modelManager?: ModelManagerClient;
  voiceCloneEnabled?: boolean;
  jobQueue?: JobQueue;
  cancelPublisher?: CancelPublisher;
}) {
  const app = await buildApp({
    logger: false,
    config: loadConfig({
      AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
      AI_LAB_DATABASE_PATH: ":memory:",
      ...(options?.voiceCloneEnabled ? { VOICE_CLONE_ENABLED: "true" } : {}),
    }),
    modelManager: options?.modelManager,
    jobQueue: options?.jobQueue,
    cancelPublisher: options?.cancelPublisher,
  });
  return app;
}
