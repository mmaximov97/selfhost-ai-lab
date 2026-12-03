import { describe, it, expect } from "vitest"
import { loadProfile, resolveProfile, type Backend } from "../src/model-manager/profiles.js"
import {
  accountedMb, evictionCandidates, fits, occupancyOf, projectedMb,
  type BackendState,
} from "../src/model-manager/budget.js"

const gpu6gb = { read: async () => ({ totalMb: 6144, usedMb: 0, freeMb: 6144 }) }

// Declare transcribe with a resident whisper (~2000 held) so the test can model
// the diarize-after-transcribe collision measured on the box. diarize comes from
// loadProfile's real default: peak 4350, retained 86.
const profile = async () => resolveProfile(loadProfile({
  SPEACHES_TRANSCRIBE_PEAK_MB: "2000",
  SPEACHES_TRANSCRIBE_RETAINED_MB: "2000",
}), gpu6gb)

const state = (workloads: string[], lastUsedAt = 0): BackendState =>
  ({ workloadsSinceStart: new Set(workloads as never), lastUsedAt, startedAt: "t0" })

describe("occupancyOf", () => {
  it("is zero for a fresh process", async () => {
    expect(occupancyOf(await profile(), "speaches", state([]))).toBe(0)
  })

  it("sums the RETAINED share of each workload — not the peak", async () => {
    // transcribe retains 2000, diarize retains 86.
    expect(occupancyOf(await profile(), "speaches", state(["transcribe", "diarize"])))
      .toBe(2000 + 86)
  })
})

describe("accountedMb", () => {
  it("uses the measured figure as a floor when it exceeds our sum", async () => {
    const active = new Map<Backend, BackendState>([["speaches", state([])]])
    expect(accountedMb(await profile(), active, 2000)).toBe(2000)
  })

  it("uses our retained sum when it exceeds the measured figure", async () => {
    const active = new Map<Backend, BackendState>([["speaches", state(["transcribe"])]])
    expect(accountedMb(await profile(), active, 0)).toBe(2000)
  })
})

describe("projectedMb", () => {
  it("adds only peak - retained for a resident workload (no double-load)", async () => {
    // transcribe resident: accounted 2000, increment peak(2000) - retained(2000) = 0.
    const active = new Map<Backend, BackendState>([["speaches", state(["transcribe"])]])
    expect(projectedMb(await profile(), active, 0, "speaches", "transcribe")).toBe(2000)
  })

  it("adds the full peak for a new workload on a live backend", async () => {
    // transcribe resident (retained 2000) + a fresh diarize peak (4350).
    const active = new Map<Backend, BackendState>([["speaches", state(["transcribe"])]])
    expect(projectedMb(await profile(), active, 0, "speaches", "diarize")).toBe(2000 + 4350)
  })
})

describe("fits — reproduces the three measured diarization outcomes", () => {
  it("rejects diarize with whisper resident: 2000 + 4350 + 512 > 6144 (observed 500)", async () => {
    const active = new Map<Backend, BackendState>([["speaches", state(["transcribe"])]])
    expect(fits(await profile(), active, 0, "speaches", "diarize")).toBe(false)
  })

  it("accepts diarize on a fresh speaches: 0 + 4350 + 512 < 6144 (observed 200)", async () => {
    const active = new Map<Backend, BackendState>([["speaches", state([])]])
    expect(fits(await profile(), active, 0, "speaches", "diarize")).toBe(true)
  })

  it("accounts for headroom against the peak", async () => {
    const p = await resolveProfile(loadProfile({ GPU_TOTAL_VRAM_MB: "4600", GPU_HEADROOM_MB: "512" }), gpu6gb)
    const active = new Map<Backend, BackendState>()
    expect(fits(p, active, 0, "speaches", "diarize")).toBe(false) // 4350 + 512 > 4600
  })
})

describe("evictionCandidates", () => {
  it("returns unleased backends oldest-first", async () => {
    const active = new Map<Backend, BackendState>([
      ["qwen", state([], 300)],
      ["speaches", state([], 100)],
      ["llama", state([], 200)],
    ])
    expect(evictionCandidates(active, new Set())).toEqual(["speaches", "llama", "qwen"])
  })

  it("never offers a leased backend", async () => {
    const active = new Map<Backend, BackendState>([
      ["speaches", state([], 100)],
      ["qwen", state([], 300)],
    ])
    expect(evictionCandidates(active, new Set<Backend>(["speaches"]))).toEqual(["qwen"])
  })
})
