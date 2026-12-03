import Fastify from "fastify"
import { gpuPools, leaseWaitTimeoutMs, loadProfile, resolveProfile, type Backend, type Workload } from "./profiles.js"
import { createDockerControl } from "./docker-control.js"
import { createGpuProbe } from "./gpu-probe.js"
import { createLeaseStore } from "./leases.js"
import { createManager, NoVramError, type Manager, type ManagerStatus } from "./manager.js"
import { createMetrics } from "./metrics.js"

const app = Fastify({ logger: true })
const loaded = loadProfile()
const docker = createDockerControl()
// One store for every card: lease ids stay unique and /lease/:id needs no pool in the URL.
const leases = createLeaseStore({ now: () => Date.now() })
const metrics = createMetrics()

// One manager per card (<BACKEND>_GPU). Each has its own probe and VRAM budget, so
// a transcription on the 1660 never evicts llama from the 2060 and vice versa.
// Nothing pinned → a single pool over every backend, the one-GPU behaviour.
const pools: Array<{ gpu: string; backends: Backend[]; manager: Manager }> = []
for (const [gpuId, backends] of gpuPools(loaded)) {
  const gpu = createGpuProbe(gpuId || undefined)
  const profile = await resolveProfile(loaded, gpu)
  app.log.info(`pool ${gpuId || "(default)"}: ${backends.join(", ")} — ${profile.totalVramMb} MiB`)
  pools.push({
    gpu: gpuId,
    backends,
    manager: createManager({
      profile, docker, gpu, leases, backends,
      now: () => Date.now(),
      waitTimeoutMs: (workload: Workload) => leaseWaitTimeoutMs(workload),
      recheckMs: Number(process.env.LEASE_RECHECK_MS ?? 5_000),
      logger: { info: m => app.log.info(m), warn: m => app.log.warn(m) },
      metrics,
      driftPollMs: Number(process.env.MODEL_MANAGER_DRIFT_POLL_MS ?? 500),
    }),
  })
}
// Adopt the backends already running (speaches has restart: unless-stopped) so
// /status reports them before the first lease on their card.
await Promise.all(pools.map(p => p.manager.reconcile()))

const managerFor = (backend: Backend): Manager =>
  pools.find(p => p.backends.includes(backend))!.manager
const profile = loaded

/**
 * The gateway only reads active_backends; leases are one shared store. `vram` keeps
 * its one-card shape for the first pool's card and `gpus` carries every card.
 */
const mergedStatus = async () => {
  const all = await Promise.all(pools.map(async p => ({ gpu: p.gpu, ...(await p.manager.status()) })))
  const first = all[0]!
  return {
    profile: first.profile,
    active_backends: all.flatMap(s => s.active_backends),
    leases: first.leases,
    vram: first.vram,
    switching: all.some(s => s.switching),
    gpus: all.map(s => ({ gpu: s.gpu || null, backends: pools.find(p => p.gpu === s.gpu)!.backends,
      active_backends: s.active_backends, vram: s.vram })),
  } satisfies ManagerStatus & { gpus: unknown[] }
}

const DEFAULT_TTL_MS = Number(process.env.LEASE_DEFAULT_TTL_MS ?? 120_000)

class HttpError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message)
  }
}

app.setErrorHandler((error: Error | HttpError, _request, reply) => {
  const status =
    error instanceof HttpError ? error.statusCode
    : error instanceof NoVramError ? error.statusCode
    : 500
  void reply.status(status).send({ error: error.message })
})

// Expire abandoned leases — the crash guard. A holder that dies must not pin the GPU.
setInterval(() => {
  for (const lease of leases.sweep()) {
    app.log.warn(`lease ${lease.id} (${lease.backend}/${lease.workload}) expired`)
  }
}, 5_000).unref()

app.get("/status", () => mergedStatus())

app.get("/metrics", async (_request, reply) => {
  void reply.header("content-type", metrics.registry.contentType)
  return metrics.registry.metrics()
})

app.post<{ Body: { backend: Backend; workload: Workload; ttl_ms?: number } }>(
  "/lease",
  async request => {
    const { backend, workload, ttl_ms } = request.body
    if (!Object.prototype.hasOwnProperty.call(profile.backends, backend)) {
      throw new HttpError(400, `Unknown backend: ${backend}`)
    }
    if (profile.backends[backend].workloads[workload] === undefined) {
      throw new HttpError(400, `Backend ${backend} does not support workload ${workload}`)
    }
    const lease = await managerFor(backend).acquire(backend, workload, ttl_ms ?? DEFAULT_TTL_MS)
    // `restarted` отвечает на вопрос, стоила ли эта аренда холодного старта (~28с)
    // или досталась даром (~100мс). Снаружи это не вывести иначе как порогом по
    // времени, а порог поедет при смене железа.
    return { lease_id: lease.id, expires_at: lease.expiresAt, restarted: lease.restarted }
  },
)

app.post<{ Params: { id: string }; Body: { ttl_ms?: number } }>(
  "/lease/:id/renew",
  async request => {
    try {
      const lease = leases.renew(request.params.id, request.body?.ttl_ms ?? DEFAULT_TTL_MS)
      return { expires_at: lease.expiresAt }
    } catch {
      throw new HttpError(404, `Unknown lease: ${request.params.id}`)
    }
  },
)

app.delete<{ Params: { id: string } }>("/lease/:id", async request => {
  // The owning pool releases it: only its waiters can use the freed VRAM.
  const lease = leases.get(request.params.id)
  if (lease) await managerFor(lease.backend).release(request.params.id)
  return { ok: true }
})

// Retained for compatibility: ensure a backend is up without holding a lease.
app.post<{ Body: { backend: Backend; workload?: Workload } }>("/activate", async request => {
  const { backend, workload } = request.body
  if (!Object.prototype.hasOwnProperty.call(profile.backends, backend)) {
    throw new HttpError(400, `Unknown backend: ${backend}`)
  }
  const w = workload ?? (Object.keys(profile.backends[backend].workloads)[0] as Workload)
  const owner = managerFor(backend)
  const lease = await owner.acquire(backend, w, 1000)
  await owner.release(lease.id)
  return { ok: true }
})

app.post<{ Body: { backend: Backend } }>("/restart", async request => {
  const { backend } = request.body
  const config = profile.backends[backend]
  if (!config) throw new HttpError(400, `Unknown backend: ${backend}`)
  await docker.stopContainer(config.containerName)
  await docker.startContainer(config.containerName)
  const ready = await docker.pollHealthz(config.healthzUrl, 2000, 180_000)
  if (!ready) throw new HttpError(408, "Backend did not become ready within 180s")
  return { ok: true }
})

await app.listen({ host: "0.0.0.0", port: 8090 })
