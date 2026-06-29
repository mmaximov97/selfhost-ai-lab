import type { createRepositories, UsageEventInput } from "../db/repositories.js";
import { audioSeconds, usageTokens } from "../metrics.js";

type Repositories = ReturnType<typeof createRepositories>;

export function recordUsage(repos: Repositories, input: UsageEventInput) {
  repos.usage.create(input);

  if (input.model && typeof input.inputTokens === "number") {
    usageTokens.inc({ direction: "input", model: input.model }, input.inputTokens);
  }
  if (input.model && typeof input.outputTokens === "number") {
    usageTokens.inc({ direction: "output", model: input.model }, input.outputTokens);
  }
  if (input.model && typeof input.audioSeconds === "number") {
    audioSeconds.inc({ direction: "input", model: input.model }, input.audioSeconds);
  }
}
