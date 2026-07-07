import { Command } from "commander";
import { pathToFileURL } from "node:url";
import { createApiKey, parseScopes } from "../auth/api-keys.js";
import { loadConfig } from "../config.js";
import { createDatabase } from "../db/database.js";
import { createRepositories, type ProjectRecord } from "../db/repositories.js";

type Repositories = ReturnType<typeof createRepositories>;
type MaybePromise<T> = T | Promise<T>;

const validBackends = ["llama", "whisper", "piper"] as const;

function printJson(value: unknown) {
  console.log(JSON.stringify(value, null, 2));
}

function parseBackend(input: string): (typeof validBackends)[number] {
  if (!validBackends.includes(input as (typeof validBackends)[number])) {
    throw new Error(`Invalid backend: ${input}`);
  }

  return input as (typeof validBackends)[number];
}

function parseCapabilities(input: string): string[] {
  const capabilities = input
    .split(",")
    .map((capability) => capability.trim())
    .filter((capability) => capability.length > 0);

  if (capabilities.length === 0) {
    throw new Error("At least one capability is required");
  }

  return [...new Set(capabilities)];
}

function parseRateLimit(input: string): number {
  const value = Number.parseInt(input, 10);
  if (!Number.isInteger(value) || value < 0 || String(value) !== input.trim()) {
    throw new Error(`Invalid --rate-limit: ${input} (expected a plain non-negative integer)`);
  }
  return value;
}

function getOrCreateProject(
  repos: Repositories,
  name: string,
): ProjectRecord {
  return repos.projects.findByName(name) ?? repos.projects.create(name);
}

export interface AdminProgramOptions {
  withRepositories: <T>(callback: (repos: Repositories) => MaybePromise<T>) => Promise<T>;
  writeJson: (value: unknown) => void;
}

export function createAdminProgram(options: AdminProgramOptions): Command {
  const program = new Command();

  program.name("ai-lab-admin").description("AI Lab administration tools");

  program
    .command("create-project")
    .argument("<name>", "project name")
    .description("Idempotently create or fetch a project")
    .action(async (name: string) => {
      const project = await options.withRepositories((repos) => getOrCreateProject(repos, name));
      options.writeJson(project);
    });

  program
    .command("create-key")
    .argument("<project>", "project name")
    .argument("<name>", "API key name")
    .option("--scopes <comma-list>", "comma-separated scopes", "chat,stt,tts")
    .option("--rate-limit <n>", "max requests per minute, 0 = unlimited", "0")
    .description("Create an API key for a project")
    .action(
      async (
        projectName: string,
        name: string,
        commandOptions: { scopes: string; rateLimit: string },
      ) => {
        const scopes = parseScopes(commandOptions.scopes);
        const rateLimitPerMinute = parseRateLimit(commandOptions.rateLimit);
        const output = await options.withRepositories((repos) => {
          const project = getOrCreateProject(repos, projectName);
          const apiKey = createApiKey(name, scopes, { rateLimitPerMinute });
          const record = repos.apiKeys.create({
            projectId: project.id,
            ...apiKey.record,
          });

          return {
            apiKey: apiKey.plaintext,
            record: {
              id: record.id,
              prefix: record.prefix,
              scopes: record.scopes,
              rateLimitPerMinute: record.rateLimitPerMinute,
            },
          };
        });
        options.writeJson(output);
      },
    );

  program
    .command("upsert-model-alias")
    .argument("<public-name>", "model name exposed through /v1/models and client requests")
    .argument("<backend-model>", "model name sent to the backend service")
    .option("--backend <backend>", "backend adapter", "llama")
    .option("--capabilities <comma-list>", "comma-separated capabilities", "chat")
    .description("Create or update a local model alias")
    .action(
      async (
        publicName: string,
        backendModel: string,
        commandOptions: { backend: string; capabilities: string },
      ) => {
        const backend = parseBackend(commandOptions.backend);
        const capabilities = parseCapabilities(commandOptions.capabilities);
        const alias = await options.withRepositories((repos) => {
          repos.modelAliases.upsert(publicName, backendModel, capabilities, backend);
          return repos.modelAliases.find(publicName);
        });

        if (!alias) {
          throw new Error("Model alias was not found after upsert");
        }

        options.writeJson(alias);
      },
    );

  return program;
}

export async function runAdminCli(argv = process.argv) {
  const program = createAdminProgram({
    withRepositories: async (callback) => {
      const config = loadConfig();
      const db = createDatabase(config.databasePath);
      const repos = createRepositories(db);

      try {
        return await callback(repos);
      } finally {
        db.close();
      }
    },
    writeJson: printJson,
  });
  await program.parseAsync(argv);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runAdminCli();
}
