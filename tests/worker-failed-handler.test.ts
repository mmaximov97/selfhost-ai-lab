import { describe, it, expect, vi, afterEach } from "vitest"
import { recordFailedAttempt } from "../src/jobs/worker.js"

// The processor swallows non-503 errors and marks them failed itself, so the only
// errors that reach BullMQ's "failed" event are the retryable 503s. That makes this
// handler the one place that can wrongly finalize a job that still has attempts left.
function failedJob(attemptsMade: number, attempts?: number) {
  return { data: { jobId: "job_x" }, attemptsMade, opts: { attempts } }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe("recordFailedAttempt", () => {
  it("leaves the job alone while BullMQ still has retries left", () => {
    const markFailed = vi.fn()
    vi.spyOn(console, "warn").mockImplementation(() => {})

    recordFailedAttempt({ markFailed }, failedJob(1, 3), new Error("backend unavailable"))

    expect(markFailed).not.toHaveBeenCalled()
  })

  it("marks the job failed once the last attempt is spent", () => {
    const markFailed = vi.fn()
    vi.spyOn(console, "error").mockImplementation(() => {})

    recordFailedAttempt({ markFailed }, failedJob(3, 3), new Error("backend unavailable"))

    expect(markFailed).toHaveBeenCalledWith("job_x", "backend unavailable")
  })

  it("does not claim 'after all retries' on an attempt that will be retried", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.spyOn(console, "error").mockImplementation(() => {})

    recordFailedAttempt({ markFailed: vi.fn() }, failedJob(1, 3), new Error("boom"))

    const logged = warn.mock.calls.flat().join(" ")
    expect(logged).not.toContain("after all retries")
    expect(logged).toContain("retry")
  })

  it("treats a job with no retry policy as final on its first failure", () => {
    const markFailed = vi.fn()
    vi.spyOn(console, "error").mockImplementation(() => {})

    recordFailedAttempt({ markFailed }, failedJob(1, undefined), new Error("boom"))

    expect(markFailed).toHaveBeenCalledWith("job_x", "boom")
  })

  it("stringifies a failure that is not an Error", () => {
    const markFailed = vi.fn()
    vi.spyOn(console, "error").mockImplementation(() => {})

    recordFailedAttempt({ markFailed }, failedJob(1, 1), "redis went away")

    expect(markFailed).toHaveBeenCalledWith("job_x", "redis went away")
  })

  it("survives a failure that carries no job context", () => {
    const markFailed = vi.fn()
    vi.spyOn(console, "error").mockImplementation(() => {})

    expect(() => recordFailedAttempt({ markFailed }, undefined, new Error("boom"))).not.toThrow()
    expect(markFailed).not.toHaveBeenCalled()
  })
})

describe("recordFailedAttempt and cancellation", () => {
  // Belt to the discard()'s braces: if the abort outruns the discard, this is
  // what stops a cancelled row from being reopened as "failed".
  it("does not overwrite a cancelled row with a failure", () => {
    const markFailed = vi.fn()
    const find = vi.fn(() => ({ status: "cancelled" }))
    vi.spyOn(console, "error").mockImplementation(() => {})
    vi.spyOn(console, "warn").mockImplementation(() => {})

    recordFailedAttempt({ markFailed, find }, failedJob(3, 3), new Error("aborted"))

    expect(markFailed).not.toHaveBeenCalled()
  })

  it("does not announce a retry for a cancelled job", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const find = vi.fn(() => ({ status: "cancelled" }))

    recordFailedAttempt({ markFailed: vi.fn(), find }, failedJob(1, 3), new Error("aborted"))

    expect(warn.mock.calls.flat().join(" ")).not.toContain("queued for retry")
  })

  it("still finalizes an ordinary failure when the row is running", () => {
    const markFailed = vi.fn()
    const find = vi.fn(() => ({ status: "running" }))
    vi.spyOn(console, "error").mockImplementation(() => {})

    recordFailedAttempt({ markFailed, find }, failedJob(3, 3), new Error("backend unavailable"))

    expect(markFailed).toHaveBeenCalledWith("job_x", "backend unavailable")
  })
})
