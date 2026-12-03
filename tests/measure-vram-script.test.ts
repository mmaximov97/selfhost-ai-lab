// tests/measure-vram-script.test.ts
import { describe, it, expect } from "vitest"
import { execFile } from "node:child_process"
import { promisify } from "node:util"

const run = promisify(execFile)
const SCRIPT = "scripts/measure-vram.sh"

describe("measure-vram.sh", () => {
  it("prints usage with --help", async () => {
    const { stdout } = await run("bash", [SCRIPT, "--help"])
    expect(stdout).toContain("Usage: scripts/measure-vram.sh")
    expect(stdout).toContain("fresh process")
  })

  it("documents both prices — measuring only one is the mistake this script exists to avoid", async () => {
    const { stdout } = await run("bash", [SCRIPT, "--help"])
    expect(stdout).toContain("peak")
    expect(stdout).toContain("retained")
  })

  it("exits non-zero without a container argument", async () => {
    await expect(run("bash", [SCRIPT])).rejects.toMatchObject({ code: 2 })
  })
})
