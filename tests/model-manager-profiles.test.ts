import { describe, it, expect } from "vitest"
import { loadProfile, resolveProfile } from "../src/model-manager/profiles.js"

describe("loadProfile", () => {
  it("defaults to constrained_gpu with an auto budget", () => {
    const p = loadProfile({})
    expect(p.name).toBe("constrained_gpu")
    expect(p.totalVramMb).toBe("auto")
    expect(p.headroomMb).toBe(512)
  })

  it("declares the measured workloads with both prices", () => {
    const w = loadProfile({}).backends
    expect(w.speaches.workloads.transcribe).toEqual({ peakMb: 4866, retainedMb: 2082 })
    expect(w.speaches.workloads.diarize).toEqual({ peakMb: 4350, retainedMb: 86 })
    expect(w.speaches.workloads.tts).toEqual({ peakMb: 222, retainedMb: 222 })
    expect(w.llama.workloads.chat).toEqual({ peakMb: 4022, retainedMb: 4012 })
    expect(w.qwen.workloads.speech).toEqual({ peakMb: 4208, retainedMb: 2280 })
  })

  it("leaves fish undeclared — the container does not exist and was never measured", () => {
    expect(loadProfile({}).backends.fish.workloads.speech).toBeUndefined()
  })

  it("env overrides a measured default", () => {
    const p = loadProfile({
      GPU_HEADROOM_MB: "256",
      SPEACHES_TRANSCRIBE_PEAK_MB: "2500",
      SPEACHES_TRANSCRIBE_RETAINED_MB: "2000",
    })
    expect(p.headroomMb).toBe(256)
    expect(p.backends.speaches.workloads.transcribe).toEqual({ peakMb: 2500, retainedMb: 2000 })
  })

  it("a half-declared env override falls back to the default, not undefined", () => {
    // A peak without a retained is not a price; the measured default stands.
    expect(loadProfile({ LLAMA_CHAT_PEAK_MB: "9999" }).backends.llama.workloads.chat)
      .toEqual({ peakMb: 4022, retainedMb: 4012 })
  })

  it("leaves fish overridable by env for when the container exists", () => {
    expect(loadProfile({ FISH_SPEECH_PEAK_MB: "2000", FISH_SPEECH_RETAINED_MB: "1800" })
      .backends.fish.workloads.speech).toEqual({ peakMb: 2000, retainedMb: 1800 })
  })

  it("no longer exposes a strategy", () => {
    expect("strategy" in loadProfile({})).toBe(false)
  })

  it("prices the qwen speech workload from the 2026-07-30 card measurements", () => {
    const w = loadProfile({}).backends
    expect(w.qwen.workloads.speech).toEqual({ peakMb: 4208, retainedMb: 2280 })
    expect(w.qwen.containerName).toBe("ai-lab-qwen-tts-1")
  })

  it("lets env override the qwen cost for another host", () => {
    const w = loadProfile({
      QWEN_SPEECH_PEAK_MB: "5000",
      QWEN_SPEECH_RETAINED_MB: "3000",
    }).backends
    expect(w.qwen.workloads.speech).toEqual({ peakMb: 5000, retainedMb: 3000 })
  })
})

describe("resolveProfile", () => {
  it("resolves an auto budget from the probe", async () => {
    const gpu = { read: async () => ({ totalMb: 6144, usedMb: 0, freeMb: 6144 }) }
    const r = await resolveProfile(loadProfile({}), gpu)
    expect(r.totalVramMb).toBe(6144)
  })

  it("keeps an explicit budget and does not probe", async () => {
    const gpu = { read: async () => { throw new Error("must not be called") } }
    const r = await resolveProfile(loadProfile({ GPU_TOTAL_VRAM_MB: "8192" }), gpu)
    expect(r.totalVramMb).toBe(8192)
  })
})

describe("leaseWaitTimeoutMs", () => {
  it("fails synchronous callers fast and lets jobs wait", async () => {
    const { leaseWaitTimeoutMs } = await import("../src/model-manager/profiles.js")
    // tts (piper) is synchronous: the caller has its own fallback.
    expect(leaseWaitTimeoutMs("tts", {})).toBe(30_000)
    expect(leaseWaitTimeoutMs("transcribe", {})).toBe(240_000)
    expect(leaseWaitTimeoutMs("tts", { LEASE_WAIT_TIMEOUT_MS: "5000" })).toBe(5000)
  })
})

