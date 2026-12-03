import { evictionCandidates, fits, occupancyOf, type BackendState } from "./budget.js"
import type { DockerControl } from "./docker-control.js"
import type { GpuProbe } from "./gpu-probe.js"
import type { Lease, LeaseStore } from "./leases.js"

/** Аренда плюс факт, пришлось ли ради неё поднимать контейнер бэкенда.
 *  Хранимая `Lease` этим не расширяется: факт нужен только тому, кто захватывал,
 *  и живёт ровно до ответа на POST /lease. */
export interface GrantedLease extends Lease {
  restarted: boolean
}
import type { ManagerMetrics } from "./metrics.js"
import type { Backend, ResolvedProfile, Workload } from "./profiles.js"

export interface ManagerLogger {
  info(msg: string): void
  warn(msg: string): void
}

export interface ManagerDeps {
  profile: ResolvedProfile
  docker: DockerControl
  gpu: GpuProbe
  leases: LeaseStore
  now: () => number
  /** How long an acquire may park before NoVramError; per workload so interactive TTS fails fast. */
  waitTimeoutMs: number | ((workload: Workload) => number)
  /**
   * Re-check interval while parked. A release only wakes waiters for our own leases;
   * VRAM freed by a process outside the manager (bball-vision training) signals nothing.
   */
  recheckMs?: number
  logger: ManagerLogger
  metrics?: ManagerMetrics
  driftPollMs?: number
  /**
   * Backends this manager owns — one card's pool (see gpuPools). Default: all of them.
   * reconcile() adopts any running container it recognises, so a manager that knew
   * about another card's backends would count their VRAM against its own card and
   * could evict them to make room.
   */
  backends?: Backend[]
}

export interface ManagerStatus {
  profile: string
  active_backends: Backend[]
  leases: Array<{ id: string; backend: Backend; workload: Workload; expires_at: number }>
  vram: { total_mb: number; used_mb: number; free_mb: number; retained_mb: number }
  switching: boolean
}

export class NoVramError extends Error {
  readonly statusCode = 503
  /** `outsideMb` — card VRAM no backend of ours accounts for (another process on the card). */
  constructor(backend: Backend, holders: string, outside?: { outsideMb: number; totalMb: number }) {
    const tail = outside && outside.outsideMb > 0
      ? `; ${outside.outsideMb} MiB of ${outside.totalMb} used outside the manager` : ""
    super(`No VRAM available for ${backend}; held by: ${holders}${tail}`)
  }
}

export const ALL_BACKENDS: Backend[] = ["llama", "fish", "speaches", "qwen"]

export function createManager(deps: ManagerDeps) {
  const { profile, docker, gpu, leases, now, waitTimeoutMs, logger } = deps
  const owned = deps.backends ?? ALL_BACKENDS

  const active = new Map<Backend, BackendState>()
  let chain: Promise<unknown> = Promise.resolve()
  let switching = false
  const releaseWaiters: Array<() => void> = []

  const samples = new Map<string, {
    backend: Backend; workload: Workload; usedAtAcquire: number; peakUsed: number
  }>()

  const serialize = <T>(fn: () => Promise<T>): Promise<T> => {
    const next = chain.then(fn, fn)
    chain = next.catch(() => {})
    return next
  }

  // A single poller, started lazily, updates every live lease's `peakUsed`. Peak
  // drift happens during the workload — between acquire and release, inside the
  // caller's request, which the manager does not wrap — so it cannot be read at
  // the boundaries; only polling while a lease is live captures the max.
  let poller: ReturnType<typeof setInterval> | null = null
  const ensurePoller = () => {
    if (poller || !deps.metrics || !deps.driftPollMs) return
    poller = setInterval(async () => {
      // A lease can vanish via leases.sweep() (the crash guard) without release()
      // ever running. Drop its sample here so `samples` cannot grow unbounded and
      // the size===0 stop condition below can still be reached — otherwise the
      // poller would read the GPU forever after the first abandoned lease.
      for (const id of [...samples.keys()]) if (!leases.get(id)) samples.delete(id)
      if (samples.size === 0) { clearInterval(poller!); poller = null; return }
      const { usedMb } = await gpu.read()
      for (const s of samples.values()) s.peakUsed = Math.max(s.peakUsed, usedMb)
    }, deps.driftPollMs)
    if (typeof poller.unref === "function") poller.unref()
  }

  const containerOf = (b: Backend) => profile.backends[b].containerName
  const backendOfContainer = (name: string): Backend | undefined =>
    owned.find(b => containerOf(b) === name)

  /** Belief about processes we do not own goes stale in both directions. */
  const reconcile = async (): Promise<void> => {
    const running = await docker.listRunning(owned.map(containerOf))

    for (const backend of [...active.keys()]) {
      const startedAt = running.get(containerOf(backend))
      if (startedAt === undefined) {
        // No restart policy on llama/qwen/fish: a crash leaves them dead while
        // we still count their occupancy.
        logger.warn(`reconcile: ${backend} is gone; dropping it from the budget`)
        active.delete(backend)
      } else if (startedAt !== active.get(backend)!.startedAt) {
        // speaches has restart: unless-stopped, so a crash resurrects it as a
        // fresh process holding nothing.
        logger.warn(`reconcile: ${backend} restarted underneath us; clearing its workloads`)
        active.set(backend, { workloadsSinceStart: new Set(), lastUsedAt: now(), startedAt })
      }
    }

    for (const [name, startedAt] of running) {
      const backend = backendOfContainer(name)
      if (backend && !active.has(backend)) {
        logger.info(`reconcile: ${backend} is running; assuming a fresh process`)
        active.set(backend, { workloadsSinceStart: new Set(), lastUsedAt: now(), startedAt })
      }
    }
  }

  const startedAtOf = async (backend: Backend): Promise<string> => {
    const running = await docker.listRunning([containerOf(backend)])
    return running.get(containerOf(backend)) ?? ""
  }

  const startAndWait = async (backend: Backend): Promise<void> => {
    const config = profile.backends[backend]
    await docker.startContainer(config.containerName)
    const ready = await docker.pollHealthz(config.healthzUrl, 2000, 180_000)
    if (!ready) {
      try { await docker.stopContainer(config.containerName) } catch { /* best effort */ }
      throw new Error(`Backend ${backend} did not become ready within 180s`)
    }
  }

  /**
   * Evict LRU unleased backends until the request fits. Re-reads the GPU after
   * each stop: `accountedMb` floors on the measured figure, so a stale reading
   * would keep `fits` false no matter how much we freed — and we would evict
   * every backend to make room for one.
   */
  const evictTo = async (backend: Backend, workload: Workload): Promise<boolean> => {
    let measured = (await gpu.read()).usedMb
    if (fits(profile, active, measured, backend, workload)) return true

    for (const victim of evictionCandidates(active, leases.leasedBackends())) {
      if (victim === backend) continue
      logger.info(`evicting ${victim} to make room for ${backend}/${workload}`)
      await docker.stopContainer(containerOf(victim))
      active.delete(victim)
      measured = (await gpu.read()).usedMb
      if (fits(profile, active, measured, backend, workload)) return true
    }
    return false
  }

  const grant = async (
    backend: Backend,
    workload: Workload,
    ttlMs: number,
  ): Promise<GrantedLease> => {
    // Поднимали ли контейнер в этом захвате. Именно это стоит ~28с холодного старта,
    // тогда как аренда против готового бэкенда выдаётся за ~100мс.
    const needsStart = !active.has(backend)
    if (needsStart) {
      await startAndWait(backend)
      active.set(backend, {
        workloadsSinceStart: new Set([workload]),
        lastUsedAt: now(),
        startedAt: await startedAtOf(backend),
      })
    } else {
      const state = active.get(backend)!
      state.workloadsSinceStart.add(workload)
      state.lastUsedAt = now()
    }
    const lease = leases.create(backend, workload, ttlMs)
    if (deps.metrics) {
      const { usedMb } = await gpu.read()
      samples.set(lease.id, { backend, workload, usedAtAcquire: usedMb, peakUsed: usedMb })
      ensurePoller()
    }
    return { ...lease, restarted: needsStart }
  }

  /** Would (backend, workload) fit once the backend's retained allocations are gone? */
  const restartWouldFit = async (backend: Backend, workload: Workload): Promise<boolean> => {
    const freed = occupancyOf(profile, backend, active.get(backend)!)
    if (freed === 0) return false
    const rest = new Map(active)
    rest.delete(backend)
    const measured = (await gpu.read()).usedMb
    return fits(profile, rest, Math.max(0, measured - freed), backend, workload)
  }

  const tryAcquire = async (
    backend: Backend,
    workload: Workload,
    ttlMs: number,
  ): Promise<GrantedLease | null> => {
    await reconcile()
    leases.sweep()

    if (await evictTo(backend, workload)) return grant(backend, workload, ttlMs)

    // Still short. If the target itself is holding allocations from earlier
    // workloads, only a fresh process returns them — CUDA never does.
    // This is the diarize-after-transcribe case. Restart only when the freed
    // retained share is enough: a fresh process holds nothing, and stopping it
    // for VRAM held outside the manager just leaves the backend down.
    if (active.has(backend) && leases.liveFor(backend).length === 0
      && await restartWouldFit(backend, workload)) {
      logger.info(`restarting ${backend} to clear its allocations for ${workload}`)
      await docker.stopContainer(containerOf(backend))
      active.delete(backend)
      if (await evictTo(backend, workload)) return grant(backend, workload, ttlMs)
    }

    return null
  }

  const notifyReleased = () => {
    while (releaseWaiters.length) releaseWaiters.shift()!()
  }

  return {
    activeBackends: () => active,

    /**
     * Adopt whatever is already running. Without it a pool only learns about its
     * containers on its first acquire — and the gateway's sync STT route 503s while
     * speaches is up but not yet in active_backends. With one pool any lease (llama's
     * included) reconciled everything; per-card pools must do it themselves at start.
     */
    reconcile: (): Promise<void> => serialize(reconcile),

    async acquire(backend: Backend, workload: Workload, ttlMs: number): Promise<GrantedLease> {
      const wait = typeof waitTimeoutMs === "function" ? waitTimeoutMs(workload) : waitTimeoutMs
      const deadline = now() + wait
      for (;;) {
        const lease = await serialize(async () => {
          switching = true
          try {
            return await tryAcquire(backend, workload, ttlMs)
          } finally {
            switching = false
          }
        })
        if (lease) return lease
        if (now() >= deadline) {
          const holders = leases.all().map(l => `${l.backend}/${l.workload}`).join(", ") || "none"
          // Leases only name our own holders. Without this, VRAM taken by a process the
          // manager does not run reads as "held by: none" (an STT process outside the manager).
          const { usedMb } = await gpu.read()
          let ours = 0
          for (const [b, state] of active) ours += occupancyOf(profile, b, state)
          throw new NoVramError(backend, holders,
            { outsideMb: Math.max(0, usedMb - ours), totalMb: profile.totalVramMb })
        }
        // Park until a release wakes us or the deadline fires — whichever first.
        // `wake` clears its own timer and removes itself from the queue on BOTH
        // paths, so neither a stale resolver nor an orphan timer leaks over the
        // life of the sidecar.
        await new Promise<void>(resolve => {
          let timer: ReturnType<typeof setTimeout>
          const wake = () => {
            clearTimeout(timer)
            const i = releaseWaiters.indexOf(wake)
            if (i >= 0) releaseWaiters.splice(i, 1)
            resolve()
          }
          timer = setTimeout(wake, Math.max(0, Math.min(deadline - now(), deps.recheckMs ?? 5_000)))
          if (typeof timer.unref === "function") timer.unref()
          releaseWaiters.push(wake)
        })
      }
    },

    renew(id: string, ttlMs: number): Lease {
      return leases.renew(id, ttlMs)
    },

    async release(id: string): Promise<void> {
      const sample = samples.get(id)
      samples.delete(id)
      if (sample && deps.metrics) {
        const { usedMb } = await gpu.read()
        const cost = profile.backends[sample.backend].workloads[sample.workload]
        if (cost) {
          deps.metrics.observeDrift(sample.backend, sample.workload, "peak",
            (sample.peakUsed - sample.usedAtAcquire) - cost.peakMb)
          deps.metrics.observeDrift(sample.backend, sample.workload, "retained",
            (usedMb - sample.usedAtAcquire) - cost.retainedMb)
        }
      }
      leases.release(id)
      notifyReleased()
    },

    async status(): Promise<ManagerStatus> {
      const mem = await gpu.read()
      let retained = 0
      for (const [backend, state] of active) {
        for (const w of state.workloadsSinceStart) {
          retained += profile.backends[backend].workloads[w]?.retainedMb ?? 0
        }
      }
      return {
        profile: profile.name,
        active_backends: [...active.keys()],
        leases: leases.all().map(l => ({
          id: l.id, backend: l.backend, workload: l.workload, expires_at: l.expiresAt,
        })),
        vram: {
          total_mb: mem.totalMb, used_mb: mem.usedMb, free_mb: mem.freeMb, retained_mb: retained,
        },
        switching,
      }
    },
  }
}

export type Manager = ReturnType<typeof createManager>
