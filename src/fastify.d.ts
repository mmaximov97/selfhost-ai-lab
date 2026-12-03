import type { ModelManagerClient } from "./clients/model-manager-client.js"
import type { createRepositories } from "./db/repositories.js"
import type { ApiKeyRecord } from "./db/repositories.js"
import type { AppConfig } from "./config.js"
import type { CancelPublisher } from "./jobs/cancel-channel.js"
import type { JobQueue } from "./jobs/job-service.js"
import type { SqliteDatabase } from "./db/database.js"

declare module "fastify" {
  interface FastifyInstance {
    config: AppConfig
    db: SqliteDatabase
    repos: ReturnType<typeof createRepositories>
    jobQueue: JobQueue | null
    modelManager: ModelManagerClient | null
    cancelPublisher: CancelPublisher | null
  }

  interface FastifyRequest {
    apiKeyRecord?: ApiKeyRecord
  }
}
