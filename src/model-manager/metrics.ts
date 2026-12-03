import { Counter, Gauge, Histogram, Registry } from "prom-client"

export type DriftKind = "peak" | "retained"

export interface ManagerMetrics {
  registry: Registry
  observeDrift(backend: string, workload: string, kind: DriftKind, mb: number): void
  countEviction(backend: string, reason: string): void
  observeLeaseWait(seconds: number): void
  countLeaseExpired(backend: string): void
  setVram(freeMb: number, retainedMb: number): void
}

export function createMetrics(): ManagerMetrics {
  const registry = new Registry()

  const drift = new Gauge({
    name: "model_manager_vram_drift_mb",
    help: "Measured VRAM minus declared cost. kind=peak (admission) or retained (occupancy)",
    labelNames: ["backend", "workload", "kind"],
    registers: [registry],
  })
  const evictions = new Counter({
    name: "model_manager_evictions_total",
    help: "Backends evicted to reclaim VRAM",
    labelNames: ["backend", "reason"],
    registers: [registry],
  })
  const leaseWait = new Histogram({
    name: "model_manager_lease_wait_seconds",
    help: "Time spent waiting for a lease",
    registers: [registry],
  })
  const leaseExpired = new Counter({
    name: "model_manager_lease_expired_total",
    help: "Leases expired without release — holders crashing or under-renewing",
    labelNames: ["backend"],
    registers: [registry],
  })
  const freeMb = new Gauge({
    name: "model_manager_vram_free_mb",
    help: "Free VRAM as reported by nvidia-smi",
    registers: [registry],
  })
  const retainedMb = new Gauge({
    name: "model_manager_vram_retained_mb",
    help: "VRAM the manager believes active backends still hold",
    registers: [registry],
  })

  return {
    registry,
    observeDrift: (backend, workload, kind, mb) => drift.set({ backend, workload, kind }, mb),
    countEviction: (backend, reason) => evictions.inc({ backend, reason }),
    observeLeaseWait: seconds => leaseWait.observe(seconds),
    countLeaseExpired: backend => leaseExpired.inc({ backend }),
    setVram: (free, retained) => { freeMb.set(free); retainedMb.set(retained) },
  }
}
