import { chmodSync } from "node:fs";
import { mkdtemp, readFile, readlink, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

const scriptPath = resolve("scripts/model-switch.sh");

async function createProjectFixture() {
  const projectDir = await mkdtemp(join(tmpdir(), "ai-lab-model-switch-"));
  const modelsDir = join(projectDir, "models", "llm");
  await import("node:fs/promises").then(({ mkdir }) => mkdir(modelsDir, { recursive: true }));
  await writeFile(join(modelsDir, "qwen3-4b-q4_k_m.gguf"), "model-a", "utf8");
  await writeFile(join(modelsDir, "qwen2.5-coder-7b-q4_k_m.gguf"), "model-b", "utf8");
  await symlink("qwen3-4b-q4_k_m.gguf", join(modelsDir, "active.gguf"));
  return { projectDir, modelsDir };
}

async function createFakeDocker(tempDir: string) {
  const callsFile = join(tempDir, "docker-calls.txt");
  const docker = join(tempDir, "docker");
  await writeFile(
    docker,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$*" >> "${callsFile}"\nexit 0\n`,
    "utf8",
  );
  chmodSync(docker, 0o755);
  return callsFile;
}

// Every case passes --models-dir explicitly. It used to rely on cwd alone, because the script's
// default models_dir was the relative "models/llm"; once that default became an absolute host
// path, from then on cwd isolated nothing — the suite drove the live model
// directory instead of its fixture. "switches active.gguf" repointed the real active.gguf symlink,
// while "dry-run" and "rejects unknown model names" passed vacuously against the real directory.
// Do not drop these flags: without them, `npm test` on the GPU box silently switches the live model.
describe("model-switch script", () => {
  it("switches active.gguf and restarts llama", async () => {
    const { projectDir, modelsDir } = await createProjectFixture();
    const callsFile = await createFakeDocker(projectDir);

    const result = spawnSync("bash", [scriptPath, "--models-dir", modelsDir, "qwen2.5-coder-7b"], {
      cwd: projectDir,
      env: { ...process.env, PATH: `${projectDir}:${process.env.PATH ?? ""}` },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    await expect(readlink(join(modelsDir, "active.gguf"))).resolves.toBe(
      "qwen2.5-coder-7b-q4_k_m.gguf",
    );
    await expect(readFile(callsFile, "utf8")).resolves.toBe(
      "compose --profile models restart llama\n",
    );
    expect(result.stdout).toContain("active model: qwen2.5-coder-7b-q4_k_m.gguf");
  });

  it("supports dry-run without changing active model", async () => {
    const { projectDir, modelsDir } = await createProjectFixture();
    const callsFile = await createFakeDocker(projectDir);

    const result = spawnSync("bash", [scriptPath, "--models-dir", modelsDir, "--dry-run", "qwen2.5-coder-7b"], {
      cwd: projectDir,
      env: { ...process.env, PATH: `${projectDir}:${process.env.PATH ?? ""}` },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    await expect(readlink(join(modelsDir, "active.gguf"))).resolves.toBe(
      "qwen3-4b-q4_k_m.gguf",
    );
    await expect(readFile(callsFile, "utf8")).rejects.toThrow();
    expect(result.stdout).toContain("would switch active model");
  });

  it("lists available gguf files", async () => {
    const { projectDir, modelsDir } = await createProjectFixture();

    const result = spawnSync("bash", [scriptPath, "--models-dir", modelsDir, "--list"], {
      cwd: projectDir,
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("qwen2.5-coder-7b-q4_k_m.gguf");
    expect(result.stdout).toContain("qwen3-4b-q4_k_m.gguf");
  });

  it("rejects unknown model names", async () => {
    const { projectDir, modelsDir } = await createProjectFixture();

    const result = spawnSync("bash", [scriptPath, "--models-dir", modelsDir, "missing-model"], {
      cwd: projectDir,
      encoding: "utf8",
    });

    expect(result.status).toBe(2);
    expect(result.stderr).toContain("model not found");
  });
});
