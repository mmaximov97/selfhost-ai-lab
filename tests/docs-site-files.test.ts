import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, it, expect } from "vitest";

const dir = join(process.cwd(), "docs-site");

describe("docs-site static files", () => {
  it("index.html is the guide with auth + tts examples", () => {
    const html = readFileSync(join(dir, "index.html"), "utf8");
    expect(html).toContain("AI Lab API");
    expect(html).toContain("Authorization: Bearer");
    expect(html).toContain("local/qwen-tts");
    expect(html).toContain("/docs/reference.html");
  });

  it("reference.html wires the spec and vendored Scalar", () => {
    const html = readFileSync(join(dir, "reference.html"), "utf8");
    expect(html).toContain('data-url="./openapi.yaml"');
    expect(html).toContain("./vendor/scalar.standalone.js");
  });

  it("vendored Scalar JS is present and non-trivial", () => {
    expect(statSync(join(dir, "vendor/scalar.standalone.js")).size).toBeGreaterThan(10000);
  });
});
