import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const scriptPath = resolve("scripts/model-fit.sh");

describe("model-fit script", () => {
  it("runs llmfit recommend for llama.cpp with hardware overrides", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "ai-lab-llmfit-"));
    const argsFile = join(tempDir, "args.txt");
    const fakeLlmfit = join(tempDir, "llmfit");
    await writeFile(
      fakeLlmfit,
      `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argsFile}"\nprintf '{"models":[{"name":"qwen"}]}\\n'\n`,
      "utf8",
    );
    chmodSync(fakeLlmfit, 0o755);

    const result = spawnSync(
      "bash",
      [
        scriptPath,
        "--memory",
        "6G",
        "--ram",
        "32G",
        "--cpu-cores",
        "12",
        "--max-context",
        "8192",
        "--limit",
        "3",
        "--use-case",
        "coding",
      ],
      {
        cwd: resolve("."),
        env: { ...process.env, PATH: `${tempDir}:${process.env.PATH ?? ""}` },
        encoding: "utf8",
      },
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('"models"');
    await expect(readFile(argsFile, "utf8")).resolves.toBe(
      [
        "--memory=6G",
        "--ram=32G",
        "--cpu-cores=12",
        "--max-context=8192",
        "recommend",
        "--json",
        "--force-runtime",
        "llamacpp",
        "--use-case",
        "coding",
        "--limit",
        "3",
        "",
      ].join("\n"),
    );
  });

  it("explains how to install llmfit when it is missing", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "ai-lab-no-llmfit-"));
    const result = spawnSync("bash", [scriptPath], {
      cwd: resolve("."),
      env: { ...process.env, PATH: `${tempDir}:/usr/bin:/bin` },
      encoding: "utf8",
    });

    expect(result.status).toBe(127);
    expect(result.stderr).toContain("llmfit is not installed");
    expect(result.stderr).toContain("https://llmfit.axjns.dev/install.sh");
  });
});
