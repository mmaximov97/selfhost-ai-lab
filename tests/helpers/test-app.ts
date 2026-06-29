import { buildApp } from "../../src/app.js";
import { loadConfig } from "../../src/config.js";
import type { ModelManagerClient } from "../../src/clients/model-manager-client.js";

export async function makeTestApp(options?: { modelManager?: ModelManagerClient }) {
  const app = await buildApp({
    logger: false,
    config: loadConfig({
      AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
      AI_LAB_DATABASE_PATH: ":memory:",
    }),
    modelManager: options?.modelManager,
  });
  return app;
}
