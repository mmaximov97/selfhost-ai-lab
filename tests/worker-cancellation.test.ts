import { describe, it, expect } from "vitest"
import { createCancellationRegistry } from "../src/jobs/worker.js"

describe("createCancellationRegistry", () => {
  it("aborts the signal of the job it was told to cancel", () => {
    const registry = createCancellationRegistry()
    const signal = registry.register("job_a")

    expect(signal.aborted).toBe(false)
    expect(registry.cancel("job_a")).toBe(true)
    expect(signal.aborted).toBe(true)
  })

  // Concurrency is 1 today, but a cancellation that aborted "whatever is
  // running" would become a data-loss bug the day it is raised.
  it("leaves other jobs alone", () => {
    const registry = createCancellationRegistry()
    const a = registry.register("job_a")
    const b = registry.register("job_b")

    registry.cancel("job_a")

    expect(a.aborted).toBe(true)
    expect(b.aborted).toBe(false)
  })

  it("reports false for a job it does not know", () => {
    const registry = createCancellationRegistry()
    expect(registry.cancel("job_ghost")).toBe(false)
  })

  // The processor asks this in its catch block to tell "the user cancelled"
  // from "the backend died", and it asks AFTER the abort has propagated — so
  // the answer has to outlive the abort itself.
  it("remembers that a job was cancelled until it is released", () => {
    const registry = createCancellationRegistry()
    registry.register("job_a")
    registry.cancel("job_a")

    expect(registry.isCancelled("job_a")).toBe(true)
    registry.release("job_a")
    expect(registry.isCancelled("job_a")).toBe(false)
  })

  it("forgets a job once released so a retry starts clean", () => {
    const registry = createCancellationRegistry()
    registry.register("job_a")
    registry.release("job_a")

    const second = registry.register("job_a")
    expect(second.aborted).toBe(false)
  })
})
