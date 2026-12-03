import { describe, it, expect } from "vitest"
import { loadProfile, resolveProfile } from "../src/model-manager/profiles.js"
import { createLeaseStore } from "../src/model-manager/leases.js"
import { createManager } from "../src/model-manager/manager.js"

const clock = () => {
  let t = 1000
  return { now: () => t, advance: (ms: number) => { t += ms } }
}

const fakes = (opts: { usedMb?: number; running?: string[] } = {}) => {
  const started: string[] = []
  const stopped: string[] = []
  const usedMb = opts.usedMb ?? 0
  let epoch = 0
  const running = new Map<string, string>((opts.running ?? []).map(n => [n, "t0"]))
  const docker = {
    startContainer: async (n: string) => { started.push(n); running.set(n, `t${++epoch}`) },
    stopContainer: async (n: string) => { stopped.push(n); running.delete(n) },
    pollHealthz: async () => true,
    listRunning: async (names: string[]) => new Map([...running].filter(([n]) => names.includes(n))),
  }
  return {
    started, stopped, docker,
    gpu: { read: async () => ({ totalMb: 6144, usedMb, freeMb: 6144 - usedMb }) },
  }
}

const COSTS = {
  LLAMA_CHAT_PEAK_MB: "4500", LLAMA_CHAT_RETAINED_MB: "4500",
  QWEN_SPEECH_PEAK_MB: "2200", QWEN_SPEECH_RETAINED_MB: "1900",
  SPEACHES_TRANSCRIBE_PEAK_MB: "2000", SPEACHES_TRANSCRIBE_RETAINED_MB: "2000",
}

const build = async (f: ReturnType<typeof fakes>, c = clock()) => {
  const profile = await resolveProfile(loadProfile(COSTS), f.gpu)
  return createManager({
    profile, docker: f.docker, gpu: f.gpu,
    leases: createLeaseStore({ now: c.now }),
    now: c.now, waitTimeoutMs: 0,
    logger: { info: () => {}, warn: () => {} },
  })
}

describe("acquire reports whether a container had to be started", () => {
  it("marks the lease restarted when the backend was not running", async () => {
    // This is the expensive case: ~28s of cold load, measured on the box. The digest
    // counts these, so acquire has to say it happened — the caller cannot tell from
    // the outside without guessing from elapsed time, and a time threshold would
    // drift with hardware.
    const f = fakes()
    const m = await build(f)

    const lease = await m.acquire("speaches", "transcribe", 60_000)

    expect(f.started).toContain("ai-lab-speaches-1")
    expect(lease.restarted).toBe(true)
  })

  it("does not mark a lease restarted when the backend is already up", async () => {
    // The cheap case: ~100ms. Counting it as a restart would drown the real ones.
    const f = fakes({ running: ["ai-lab-speaches-1"] })
    const m = await build(f)
    await m.acquire("speaches", "transcribe", 60_000)
    f.started.length = 0

    const second = await m.acquire("speaches", "transcribe", 60_000)

    expect(f.started).toHaveLength(0)
    expect(second.restarted).toBe(false)
  })
})
