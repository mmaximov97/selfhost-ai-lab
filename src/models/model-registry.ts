import type { ModelAliasRecord } from "../db/repositories.js";
import { ApiError } from "../errors.js";

export function requireModelCapability(
  model: ModelAliasRecord | null,
  capability: string,
): ModelAliasRecord {
  if (!model) {
    throw new ApiError("Unknown model", 404, "not_found");
  }

  if (!model.capabilities.includes(capability)) {
    throw new ApiError(
      `Model does not support capability: ${capability}`,
      422,
      "unsupported_capability",
    );
  }

  return model;
}
