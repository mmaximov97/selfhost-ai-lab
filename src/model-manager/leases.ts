import { randomUUID } from "node:crypto"
import type { Backend, Workload } from "./profiles.js"

export interface Lease {
  id: string
  backend: Backend
  workload: Workload
  expiresAt: number
}

export interface LeaseStore {
  create(backend: Backend, workload: Workload, ttlMs: number): Lease
  renew(id: string, ttlMs: number): Lease
  release(id: string): boolean
  get(id: string): Lease | undefined
  leasedBackends(): Set<Backend>
  liveFor(backend: Backend): Lease[]
  all(): Lease[]
  /** Drops expired leases; returns what was dropped. */
  sweep(): Lease[]
}

export interface LeaseStoreDeps {
  now: () => number
  nextId?: () => string
}

export function createLeaseStore({ now, nextId }: LeaseStoreDeps): LeaseStore {
  const leases = new Map<string, Lease>()
  const genId = nextId ?? (() => `lease_${randomUUID()}`)

  return {
    create(backend, workload, ttlMs) {
      const lease: Lease = { id: genId(), backend, workload, expiresAt: now() + ttlMs }
      leases.set(lease.id, lease)
      return lease
    },
    renew(id, ttlMs) {
      const lease = leases.get(id)
      if (!lease) throw new Error(`Unknown lease: ${id}`)
      lease.expiresAt = now() + ttlMs
      return lease
    },
    release(id) {
      return leases.delete(id)
    },
    get(id) {
      return leases.get(id)
    },
    leasedBackends() {
      return new Set([...leases.values()].map(l => l.backend))
    },
    liveFor(backend) {
      return [...leases.values()].filter(l => l.backend === backend)
    },
    all() {
      return [...leases.values()]
    },
    sweep() {
      const t = now()
      const expired = [...leases.values()].filter(l => l.expiresAt <= t)
      for (const lease of expired) leases.delete(lease.id)
      return expired
    },
  }
}
