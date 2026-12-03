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

export function requiresToolsCapability(payload: { tools?: unknown }): boolean {
  return Array.isArray(payload.tools) && payload.tools.length > 0;
}

export function requiresJsonSchemaCapability(payload: { response_format?: unknown }): boolean {
  const responseFormat = payload.response_format;
  return (
    !!responseFormat &&
    (typeof responseFormat !== "object" ||
      responseFormat === null ||
      !("type" in responseFormat) ||
      (responseFormat as { type?: unknown }).type !== "text")
  );
}
