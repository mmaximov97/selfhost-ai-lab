import type { Backend, ResolvedProfile, Workload, WorkloadCost } from "./profiles.js"

export interface BackendState {
  /** Distinct workloads this process has run. Retained memory never comes back
      without a restart, so these accumulate until the process restarts. */
  workloadsSinceStart: Set<Workload>
  lastUsedAt: number
  /**
   * Container's State.StartedAt. Identifies the *process*, not the container:
   * the name survives a restart, this does not. A change means the allocations
   * are gone and workloadsSinceStart must be cleared.
   */
  startedAt: string
}

export function costOf(
  profile: ResolvedProfile,
  backend: Backend,
  workload: Workload,
): WorkloadCost {
  const cost = profile.backends[backend].workloads[workload]
  if (cost === undefined) {
    // Undeclared = un-leasable, by design. Refuse rather than guess.
    throw new Error(`Backend ${backend} has no declared cost for workload ${workload}`)
  }
  return cost
}

/** Retained VRAM held by a process: sum of the retained share of each workload it ran. */
export function occupancyOf(
  profile: ResolvedProfile,
  backend: Backend,
  state: BackendState,
): number {
  let total = 0
  for (const workload of state.workloadsSinceStart) {
    total += costOf(profile, backend, workload).retainedMb
  }
  return total
}

/**
 * What we must assume is taken: the larger of our own retained accounting and
 * the card's reading. Reality can only make us more conservative, never less.
 */
export function accountedMb(
  profile: ResolvedProfile,
  active: Map<Backend, BackendState>,
  measuredUsedMb: number,
): number {
  let sum = 0
  for (const [backend, state] of active) sum += occupancyOf(profile, backend, state)
  return Math.max(sum, measuredUsedMb)
}

/**
 * VRAM in flight if we admit (backend, workload) now.
 *
 * A new workload adds its full peak. A resident one adds only peak − retained:
 * its retained share is already inside `accounted`, and re-running it tops out
 * at peak, not peak-on-top-of-retained. Without the subtraction a second
 * transcription would be priced as if whisper had to be loaded twice.
 */
export function projectedMb(
  profile: ResolvedProfile,
  active: Map<Backend, BackendState>,
  measuredUsedMb: number,
  backend: Backend,
  workload: Workload,
): number {
  const { peakMb, retainedMb } = costOf(profile, backend, workload)
  const resident = active.get(backend)?.workloadsSinceStart.has(workload) ?? false
  const increment = resident ? peakMb - retainedMb : peakMb
  return accountedMb(profile, active, measuredUsedMb) + increment
}

export function fits(
  profile: ResolvedProfile,
  active: Map<Backend, BackendState>,
  measuredUsedMb: number,
  backend: Backend,
  workload: Workload,
): boolean {
  return projectedMb(profile, active, measuredUsedMb, backend, workload)
    + profile.headroomMb <= profile.totalVramMb
}

/** Unleased active backends, least-recently-used first. */
export function evictionCandidates(
  active: Map<Backend, BackendState>,
  leased: Set<Backend>,
): Backend[] {
  return [...active.entries()]
    .filter(([backend]) => !leased.has(backend))
    .sort(([, a], [, b]) => a.lastUsedAt - b.lastUsedAt)
    .map(([backend]) => backend)
}
