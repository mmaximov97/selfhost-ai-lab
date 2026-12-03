import { describe, it, expect } from "vitest"
import { createMetrics } from "../src/model-manager/metrics.js"

describe("createMetrics", () => {
  it("exposes drift per backend, workload, and kind (peak vs retained)", async () => {
    const m = createMetrics()
    m.observeDrift("speaches", "diarize", "peak", 412)
    m.observeDrift("speaches", "diarize", "retained", -5)
    const out = await m.registry.metrics()
    expect(out).toContain('model_manager_vram_drift_mb{backend="speaches",workload="diarize",kind="peak"} 412')
    expect(out).toContain('model_manager_vram_drift_mb{backend="speaches",workload="diarize",kind="retained"} -5')
  })

  it("counts evictions and expired leases", async () => {
    const m = createMetrics()
    m.countEviction("qwen", "pressure")
    m.countLeaseExpired("llama")
    const out = await m.registry.metrics()
    expect(out).toContain('model_manager_evictions_total{backend="qwen",reason="pressure"} 1')
    expect(out).toContain('model_manager_lease_expired_total{backend="llama"} 1')
  })
})
