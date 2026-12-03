import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { ModelManagerClient, type LeaseEvent } from "./clients/model-manager-client.js";
import { createCancelPublisher } from "./jobs/cancel-channel.js";
import { createJobQueue } from "./jobs/job-service.js";
import { makeLeaseRecorder } from "./usage/lease-recorder.js";

const config = loadConfig();
const jobQueue = createJobQueue(config.redisUrl);
const cancelPublisher = createCancelPublisher(config.redisUrl)

// The client has to exist before buildApp (it is decorated onto the instance), but
// the repositories it records into are created inside it — hence the indirection.
// Nothing takes a lease before the server is up, so the hole is never observed.
let recordLeaseEvent: ((event: LeaseEvent) => void) | null = null;
const modelManager = new ModelManagerClient(config.modelManagerUrl, {
  recorder: (event) => recordLeaseEvent?.(event),
});

const app = await buildApp({ config, jobQueue, modelManager, cancelPublisher })
recordLeaseEvent = makeLeaseRecorder(app.repos, app.log);

app.addHook("onClose", async () => {
  await jobQueue.close();
  await cancelPublisher.close();
});

await app.listen({ host: config.host, port: config.port });
