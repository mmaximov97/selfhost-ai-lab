import { describe, it, expect } from "vitest"
import { createLeaseStore } from "../src/model-manager/leases.js"

const fixedClock = () => {
  let t = 1000
  return { now: () => t, advance: (ms: number) => { t += ms } }
}

describe("createLeaseStore", () => {
  it("creates a lease that expires at now + ttl", () => {
    const clock = fixedClock()
    const store = createLeaseStore({ now: clock.now })
    const lease = store.create("speaches", "transcribe", 5000)
    expect(lease.expiresAt).toBe(6000)
    expect(store.leasedBackends()).toEqual(new Set(["speaches"]))
  })

  it("renew pushes the expiry out from the current time", () => {
    const clock = fixedClock()
    const store = createLeaseStore({ now: clock.now })
    const lease = store.create("speaches", "transcribe", 5000)
    clock.advance(4000)
    expect(store.renew(lease.id, 5000).expiresAt).toBe(10000)
  })

  it("release removes the lease and frees the backend", () => {
    const store = createLeaseStore({ now: fixedClock().now })
    const lease = store.create("qwen", "speech", 5000)
    expect(store.release(lease.id)).toBe(true)
    expect(store.leasedBackends()).toEqual(new Set())
    expect(store.release(lease.id)).toBe(false)
  })

  it("sweep drops expired leases and returns them — the crash guard", () => {
    const clock = fixedClock()
    const store = createLeaseStore({ now: clock.now })
    const lease = store.create("llama", "chat", 5000)
    expect(store.sweep()).toEqual([])
    clock.advance(5001)
    expect(store.sweep().map(l => l.id)).toEqual([lease.id])
    expect(store.leasedBackends()).toEqual(new Set())
  })

  it("keeps a backend leased while any one of several leases is live", () => {
    const store = createLeaseStore({ now: fixedClock().now })
    const a = store.create("speaches", "transcribe", 5000)
    store.create("speaches", "transcribe", 5000)
    store.release(a.id)
    expect(store.leasedBackends()).toEqual(new Set(["speaches"]))
    expect(store.liveFor("speaches")).toHaveLength(1)
  })

  it("renewing an unknown lease throws", () => {
    const store = createLeaseStore({ now: fixedClock().now })
    expect(() => store.renew("lease_nope", 1000)).toThrow(/unknown lease/i)
  })
})
