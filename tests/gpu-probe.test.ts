import { describe, it, expect } from "vitest"
import { parseGpuMemory } from "../src/model-manager/gpu-probe.js"

describe("parseGpuMemory", () => {
  it("parses nvidia-smi csv,noheader,nounits output", () => {
    expect(parseGpuMemory("6144, 2288, 3856\n")).toEqual({
      totalMb: 6144,
      usedMb: 2288,
      freeMb: 3856,
    })
  })

  it("takes the first GPU when several are reported", () => {
    expect(parseGpuMemory("6144, 2288, 3856\n24576, 100, 24476\n").totalMb).toBe(6144)
  })

  it("throws on unparseable output", () => {
    expect(() => parseGpuMemory("nvidia-smi: command not found")).toThrow(/unparseable/i)
  })
})
