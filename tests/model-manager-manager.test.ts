import { describe, it, expect } from "vitest"
import { loadProfile, resolveProfile, type Backend, type Workload } from "../src/model-manager/profiles.js"
import { createLeaseStore } from "../src/model-manager/leases.js"
import { createManager, ALL_BACKENDS } from "../src/model-manager/manager.js"
import { createMetrics } from "../src/model-manager/metrics.js"

const clock = () => {
  let t = 1000
  return { now: () => t, advance: (ms: number) => { t += ms } }
}

/**
 * `running` maps container name → StartedAt. Each start gets a distinct
 * StartedAt so the fake can express "restarted underneath us", which is the
 * only thing that distinguishes a fresh process from the one we remember.
 */
const fakes = (opts: { usedMb?: number; running?: string[] } = {}) => {
  const started: string[] = []
  const stopped: string[] = []
  let usedMb = opts.usedMb ?? 0
  let epoch = 0
  const running = new Map<string, string>((opts.running ?? []).map(n => [n, "t0"]))
  const docker = {
    startContainer: async (n: string) => { started.push(n); running.set(n, `t${++epoch}`) },
    stopContainer: async (n: string) => { stopped.push(n); running.delete(n) },
    pollHealthz: async () => true,
    listRunning: async (names: string[]) =>
      new Map([...running].filter(([n]) => names.includes(n))),
  }
  return {
    started, stopped, running, docker,
    setUsed: (mb: number) => { usedMb = mb },
    gpu: { read: async () => ({ totalMb: 6144, usedMb, freeMb: 6144 - usedMb }) },
  }
}

// Declare the costs these tests exercise. diarize (peak 4350 / retained 86) comes
// from loadProfile's real default. The rest are undeclared by default — an
// undeclared workload is un-leasable, so tests must name their prices.
const COSTS = {
  LLAMA_CHAT_PEAK_MB: "4500", LLAMA_CHAT_RETAINED_MB: "4500",
  QWEN_SPEECH_PEAK_MB: "2200", QWEN_SPEECH_RETAINED_MB: "1900",
  SPEACHES_TRANSCRIBE_PEAK_MB: "2000", SPEACHES_TRANSCRIBE_RETAINED_MB: "2000",
}

const build = async (
  f: ReturnType<typeof fakes>, c = clock(),
  waitTimeoutMs: number | ((w: Workload) => number) = 0, recheckMs?: number,
) => {
  const profile = await resolveProfile(loadProfile(COSTS), f.gpu)
  return createManager({
    profile, docker: f.docker, gpu: f.gpu,
    leases: createLeaseStore({ now: c.now }),
    now: c.now, waitTimeoutMs, recheckMs,
    logger: { info: () => {}, warn: () => {} },
  })
}

describe("ALL_BACKENDS", () => {
  it("reconciles every declared backend, not a subset", () => {
    // ALL_BACKENDS is typed Backend[], and a subset array satisfies that type, so
    // TypeScript cannot catch a missing entry. reconcile() deletes any backend docker
    // was not asked about, so an omission here silently drops live leases.
    const declared = Object.keys(loadProfile({}).backends).sort()
    expect([...ALL_BACKENDS].sort()).toEqual(declared)
  })
})

describe("acquire", () => {
  it("starts a backend that is not running and leases it", async () => {
    const f = fakes()
    const m = await build(f)
    const lease = await m.acquire("speaches", "transcribe", 5000)
    expect(f.started).toEqual(["ai-lab-speaches-1"])
    expect(lease.backend).toBe("speaches")
  })

  it("does not restart for a workload already resident", async () => {
    const f = fakes()
    const m = await build(f)
    const a = await m.acquire("speaches", "transcribe", 5000)
    await m.release(a.id)
    f.started.length = 0
    await m.acquire("speaches", "transcribe", 5000)
    expect(f.started).toEqual([])
    expect(f.stopped).toEqual([])
  })

  it("restarts speaches when diarize will not fit on top of transcribe", async () => {
    const f = fakes()
    const m = await build(f)
    const a = await m.acquire("speaches", "transcribe", 5000)
    await m.release(a.id)
    f.started.length = 0
    await m.acquire("speaches", "diarize", 5000)
    expect(f.stopped).toEqual(["ai-lab-speaches-1"])
    expect(f.started).toEqual(["ai-lab-speaches-1"])
  })

  it("does not restart a fresh backend when VRAM is held outside the manager", async () => {
    // Another GPU process held ~1 GB of the card without a lease. A fresh speaches
    // holds nothing, so stopping it frees nothing — it was stopped, never came back,
    // and every lease after that waited 240s for a 503 while monitoring saw it down.
    const f = fakes({ usedMb: 4000, running: ["ai-lab-speaches-1"] })
    const m = await build(f)
    await expect(m.acquire("speaches", "transcribe", 5000)).rejects.toThrow(/no vram available/i)
    expect(f.stopped).toEqual([])
  })

  it("evicts the LRU unleased backend to make room", async () => {
    const f = fakes()
    const c = clock()
    const m = await build(f, c)
    const a = await m.acquire("qwen", "speech", 5000)
    await m.release(a.id)
    c.advance(100)
    await m.acquire("llama", "chat", 5000)
    expect(f.stopped).toEqual(["ai-lab-qwen-tts-1"])
  })

  it("never evicts a leased backend — times out instead", async () => {
    const f = fakes()
    const m = await build(f)
    await m.acquire("qwen", "speech", 60_000)
    await expect(m.acquire("llama", "chat", 5000)).rejects.toThrow(/no vram available/i)
    expect(f.stopped).toEqual([])
  })

  it("parks when nothing is evictable, then wakes and grants on a release", async () => {
    const f = fakes()
    const m = await build(f, clock(), 60_000)          // long wait window → parks, not timeout
    const held = await m.acquire("qwen", "speech", 60_000)   // leased, can't be evicted

    // llama cannot fit while qwen is leased → this acquire parks in releaseWaiters.
    let granted = false
    const pending = m.acquire("llama", "chat", 5000).then(l => { granted = true; return l })
    await new Promise(r => setTimeout(r, 20))          // let it reach the park
    expect(granted).toBe(false)
    expect(f.stopped).toEqual([])

    // Releasing qwen wakes the waiter; the retry can now evict the unleased qwen and grant.
    await m.release(held.id)
    const lease = await pending
    expect(lease.backend).toBe("llama")
    expect(f.stopped).toContain("ai-lab-qwen-tts-1")
  })

  it("grants once VRAM held outside the manager is freed, without any release", async () => {
    // bball-vision training borrows the GPU without a lease, so nothing ever calls
    // release() for it. Only the periodic recheck can notice the memory came back.
    const f = fakes({ usedMb: 5000 })
    const m = await build(f, clock(), 60_000, 10)
    let granted = false
    const pending = m.acquire("speaches", "diarize", 5000).then(l => { granted = true; return l })
    await new Promise(r => setTimeout(r, 30))
    expect(granted).toBe(false)

    f.setUsed(0)
    const lease = await pending
    expect(lease.backend).toBe("speaches")
  })

  it("gives each workload its own wait window", async () => {
    const f = fakes({ usedMb: 5000 })
    const c = clock()
    const m = await build(f, c, w => (w === "tts" ? 0 : 60_000), 10)
    // the job workload parks instead of failing…
    let settled = false
    const pending = m.acquire("speaches", "diarize", 5000).finally(() => { settled = true })
    await new Promise(r => setTimeout(r, 30))
    expect(settled).toBe(false)
    // …and fails once its own window has passed.
    c.advance(60_000)
    await expect(pending).rejects.toThrow(/no vram available/i)
  })

  it("respects the measured floor over its own accounting", async () => {
    const f = fakes({ usedMb: 5800 })
    const m = await build(f)
    await expect(m.acquire("speaches", "diarize", 5000)).rejects.toThrow(/no vram available/i)
  })
})

describe("reconcile", () => {
  it("drops a backend whose container died — llama/qwen/fish have no restart policy", async () => {
    const f = fakes()
    const m = await build(f)
    const a = await m.acquire("qwen", "speech", 5000)
    await m.release(a.id)
    expect(m.activeBackends().has("qwen" as Backend)).toBe(true)

    f.running.delete("ai-lab-qwen-tts-1")            // crashed; nothing restarts it

    const b = await m.acquire("llama", "chat", 5000)   // any acquire reconciles first
    await m.release(b.id)
    expect(m.activeBackends().has("qwen" as Backend)).toBe(false)
    expect(f.stopped).toEqual([])                // never stopped it — it was already gone
  })

  it("clears workloads for a container that restarted underneath it", async () => {
    const f = fakes()
    const m = await build(f)
    const a = await m.acquire("speaches", "transcribe", 5000)
    await m.release(a.id)
    expect(m.activeBackends().get("speaches" as Backend)?.workloadsSinceStart.has("transcribe"))
      .toBe(true)

    // speaches has restart: unless-stopped — it crashed and docker brought it
    // back as a *fresh* process. Same name, new StartedAt, holding nothing.
    f.running.set("ai-lab-speaches-1", "t-restarted")

    const b = await m.acquire("qwen", "speech", 5000)   // forces a reconcile
    await m.release(b.id)

    const speaches = m.activeBackends().get("speaches" as Backend)
    expect(speaches?.startedAt).toBe("t-restarted")
    expect(speaches?.workloadsSinceStart.size).toBe(0)
  })
})

describe("drift metrics wiring", () => {
  it("emits peak and retained drift with correct kind and value on release", async () => {
    const f = fakes()
    const c = clock()
    const calls: Array<[string, string, string, number]> = []
    const metrics = { ...createMetrics(), observeDrift: (b: string, w: string, k: string, mb: number) => calls.push([b, w, k, mb]) }
    const profile = await resolveProfile(loadProfile(COSTS), f.gpu)
    const m = createManager({
      profile, docker: f.docker, gpu: f.gpu,
      leases: createLeaseStore({ now: c.now }),
      now: c.now, waitTimeoutMs: 0,
      logger: { info: () => {}, warn: () => {} },
      metrics, driftPollMs: 0,          // no real timer; grant/release still sample synchronously
    })

    f.setUsed(0)                                            // usedAtAcquire = 0
    const lease = await m.acquire("speaches", "transcribe", 5000)
    f.setUsed(1500)                                         // card now shows 1500 held
    await m.release(lease.id)

    // COSTS: transcribe peak 2000, retained 2000. No poller ran, so peakUsed stayed at
    // usedAtAcquire (0): peak drift = (0 - 0) - 2000 = -2000.
    // retained drift = (1500 - 0) - 2000 = -500.
    expect(calls.find(x => x[2] === "peak")).toEqual(["speaches", "transcribe", "peak", -2000])
    expect(calls.find(x => x[2] === "retained")).toEqual(["speaches", "transcribe", "retained", -500])
  })
})
