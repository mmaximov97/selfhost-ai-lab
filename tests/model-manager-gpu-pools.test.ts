import { describe, it, expect } from "vitest"
import { gpuPools, loadProfile, resolveProfile } from "../src/model-manager/profiles.js"
import { createLeaseStore } from "../src/model-manager/leases.js"
import { createManager } from "../src/model-manager/manager.js"

const RTX = "GPU-4e02fbb2-d299-8e06-fb0d-75869bf639eb"
const GTX = "GPU-19279780-f066-c551-6f44-e41a25899526"

describe("gpuPools", () => {
  it("keeps every backend in one default pool when nothing is pinned", () => {
    const pools = gpuPools(loadProfile({}))
    expect([...pools.keys()]).toEqual([""])
    expect([...pools.get("")!].sort()).toEqual(["fish", "llama", "qwen", "speaches"])
  })

  it("groups backends by <BACKEND>_GPU", () => {
    const pools = gpuPools(loadProfile({ LLAMA_GPU: RTX, QWEN_GPU: RTX, FISH_GPU: RTX, SPEACHES_GPU: GTX }))
    expect([...pools.get(RTX)!].sort()).toEqual(["fish", "llama", "qwen"])
    expect(pools.get(GTX)).toEqual(["speaches"])
    expect(pools.has("")).toBe(false)
  })

  it("treats an empty <BACKEND>_GPU as unpinned", () => {
    // compose passes ${SPEACHES_GPU:-}, i.e. "" when the host .env does not set it.
    expect(loadProfile({ SPEACHES_GPU: "" }).backends.speaches.gpu).toBeUndefined()
  })
})

/** One fake card: its own VRAM reading, shared docker. */
const card = (usedMb = 0) => {
  let used = usedMb
  return {
    set: (mb: number) => { used = mb },
    gpu: { read: async () => ({ totalMb: 6144, usedMb: used, freeMb: 6144 - used }) },
  }
}

const COSTS = {
  LLAMA_GPU: RTX, QWEN_GPU: RTX, FISH_GPU: RTX, SPEACHES_GPU: GTX,
  LLAMA_CHAT_PEAK_MB: "4500", LLAMA_CHAT_RETAINED_MB: "4500",
  SPEACHES_TRANSCRIBE_PEAK_MB: "4800", SPEACHES_TRANSCRIBE_RETAINED_MB: "2000",
}

const twoCards = async (running: string[] = []) => {
  const stopped: string[] = []
  const live = new Map<string, string>(running.map(n => [n, "t0"]))
  let epoch = 0
  const docker = {
    startContainer: async (n: string) => { live.set(n, `t${++epoch}`) },
    stopContainer: async (n: string) => { stopped.push(n); live.delete(n) },
    pollHealthz: async () => true,
    listRunning: async (names: string[]) => new Map([...live].filter(([n]) => names.includes(n))),
  }
  const leases = createLeaseStore({ now: () => 1000 })
  const loaded = loadProfile(COSTS)
  const cards: Record<string, ReturnType<typeof card>> = { [RTX]: card(), [GTX]: card() }
  const managers = new Map<string, ReturnType<typeof createManager>>()
  for (const [gpuId, backends] of gpuPools(loaded)) {
    const gpu = cards[gpuId]!.gpu
    managers.set(gpuId, createManager({
      profile: await resolveProfile(loaded, gpu), docker, gpu, leases, backends,
      now: () => 1000, waitTimeoutMs: 0, logger: { info: () => {}, warn: () => {} },
    }))
  }
  return { managers, cards, stopped }
}

describe("one manager per card", () => {
  it("a transcription on one card does not evict llama from the other", async () => {
    const { managers, cards, stopped } = await twoCards(["ai-lab-llama-1"])
    cards[RTX]!.set(4500)
    // A single 6 GB pool could not hold llama (4500) + transcribe (4800): it would evict llama.
    const lease = await managers.get(GTX)!.acquire("speaches", "transcribe", 5000)
    expect(lease.backend).toBe("speaches")
    expect(stopped).toEqual([])
  })

  it("a card's manager does not adopt another card's running backend", async () => {
    const { managers } = await twoCards(["ai-lab-llama-1", "ai-lab-speaches-1"])
    await managers.get(GTX)!.acquire("speaches", "transcribe", 5000)
    expect([...managers.get(GTX)!.activeBackends().keys()]).toEqual(["speaches"])
  })

  it("a card short of VRAM never stops a backend on the other card to make room", async () => {
    const { managers, cards, stopped } = await twoCards(["ai-lab-llama-1"])
    cards[GTX]!.set(2000) // something outside the manager holds the 1660
    // Stopping llama frees nothing on the 1660, so the only right answer is to refuse.
    await expect(managers.get(GTX)!.acquire("speaches", "transcribe", 5000)).rejects.toThrow(/No VRAM/)
    expect(stopped).toEqual([])
  })
  it("reconcile() adopts a card's running backends before any lease", async () => {
    const { managers } = await twoCards(["ai-lab-llama-1", "ai-lab-speaches-1"])
    await managers.get(GTX)!.reconcile()
    expect([...managers.get(GTX)!.activeBackends().keys()]).toEqual(["speaches"])
    expect([...managers.get(RTX)!.activeBackends().keys()]).toEqual([])
  })
})

describe("No VRAM error", () => {
  it("names the VRAM held outside the manager when no lease holds the card", async () => {
    // A process outside the manager held 1116 MiB of the card and the error said only "held by: none".
    const { managers, cards } = await twoCards()
    cards[GTX]!.set(1116)
    await expect(managers.get(GTX)!.acquire("speaches", "transcribe", 5000))
      .rejects.toThrow(/held by: none; 1116 MiB of 6144 used outside the manager/)
  })
})

