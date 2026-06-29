import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { ModelManagerClient } from "./clients/model-manager-client.js";
import { createJobQueue } from "./jobs/job-service.js";

const config = loadConfig();
const jobQueue = createJobQueue(config.redisUrl);
const modelManager = new ModelManagerClient(config.modelManagerUrl);
const app = await buildApp({ config, jobQueue, modelManager });

app.addHook("onClose", async () => {
  await jobQueue.close();
});

await app.listen({ host: config.host, port: config.port });
