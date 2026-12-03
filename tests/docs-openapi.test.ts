import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { describe, it, expect } from "vitest";

describe("openapi.yaml", () => {
  const doc = parse(readFileSync(join(process.cwd(), "docs-site/openapi.yaml"), "utf8")) as Record<string, unknown>;

  it("is a valid OpenAPI 3.1 document with bearer auth", () => {
    expect(String(doc.openapi)).toMatch(/^3\.1/);
    expect(doc.info).toBeTruthy();
    expect((doc.components as any)?.securitySchemes?.bearerAuth?.scheme).toBe("bearer");
  });

  it("documents the core endpoints", () => {
    const paths = doc.paths as Record<string, unknown>;
    for (const p of [
      "/v1/chat/completions",
      "/v1/audio/transcriptions",
      "/v1/audio/transcriptions/async",
      "/v1/audio/speech",
      "/v1/models",
      "/v1/jobs",
      "/v1/jobs/{id}",
      "/v1/jobs/{id}/output",
      "/v1/voice-profiles",
      "/v1/voice-profiles/{id}",
    ]) {
      expect(paths[p], `missing path ${p}`).toBeTruthy();
    }
  });

  it("documents job cancellation", () => {
    const paths = doc.paths as Record<string, any>
    expect(paths["/v1/jobs/{id}"]?.delete, "DELETE /v1/jobs/{id} is undocumented").toBeTruthy()
  });

  // I3: DELETE /v1/jobs/:id is exactly what produces this status — a published
  // contract missing it would leave a consumer (a desktop app in another
  // repository) with no documented value to expect back from a cancelled job.
  it("lists cancelled as a job status", () => {
    const schemas = (doc.components as any)?.schemas as Record<string, any>
    expect(schemas?.Job?.properties?.status?.enum).toContain("cancelled")
  });
});
