import Fastify from "fastify"
import { loadProfile, type Backend } from "./profiles.js"
import { createDockerControl } from "./docker-control.js"

const app = Fastify({ logger: true })
const profile = loadProfile()
const docker = createDockerControl()

class HttpError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message)
  }
}

let activeBackend: Backend | null = null
// Serialize activate calls — prevents concurrent VRAM switches
let activationChain: Promise<void> = Promise.resolve()
let switching = false

app.setErrorHandler((error: Error | HttpError, _request, reply) => {
  const status = error instanceof HttpError ? error.statusCode : 500
  void reply.status(status).send({ error: error.message })
})

app.get("/status", async () => ({
  profile: profile.name,
  active_backends: activeBackend ? [activeBackend] : [],
  switching,
}))

app.post<{ Body: { backend: Backend } }>("/activate", async (request) => {
  const { backend } = request.body

  if (!Object.prototype.hasOwnProperty.call(profile.backends, backend)) {
    throw new HttpError(400, `Unknown backend: ${backend}`)
  }

  if (profile.strategy === "concurrent") return { ok: true }

  let resolveSwitch!: () => void
  let rejectSwitch!: (e: unknown) => void
  const switchDone = new Promise<void>((res, rej) => {
    resolveSwitch = res
    rejectSwitch = rej
  })

  activationChain = activationChain.then(async () => {
    try {
      switching = true

      if (activeBackend === backend) {
        resolveSwitch()
        switching = false
        return
      }

      if (activeBackend !== null) {
        await docker.stopContainer(profile.backends[activeBackend].containerName)
        activeBackend = null
      }

      const config = profile.backends[backend]
      await docker.startContainer(config.containerName)

      const ready = await docker.pollHealthz(config.healthzUrl, 2000, 180000)
      if (!ready) {
        try { await docker.stopContainer(config.containerName) } catch { /* best effort */ }
        throw new HttpError(408, "Backend did not become ready within 60s")
      }

      activeBackend = backend
      switching = false
      resolveSwitch()
    } catch (err) {
      switching = false
      rejectSwitch(err)
    }
  })

  await switchDone
  return { ok: true }
})

// Force-restart a backend's container to reclaim VRAM. Unlike /activate (a no-op when the
// backend is already active), this always stops+starts the target process. Needed because
// speaches' DELETE /v1/models frees the model from its registry but the CUDA allocator keeps
// the GPU memory — only a fresh process returns VRAM (e.g. so diarization can run after
// transcription on a constrained GPU). Serialized on the same chain as /activate.
app.post<{ Body: { backend: Backend } }>("/restart", async (request) => {
  const { backend } = request.body

  if (!Object.prototype.hasOwnProperty.call(profile.backends, backend)) {
    throw new HttpError(400, `Unknown backend: ${backend}`)
  }

  if (profile.strategy === "concurrent") return { ok: true }

  let resolveSwitch!: () => void
  let rejectSwitch!: (e: unknown) => void
  const switchDone = new Promise<void>((res, rej) => {
    resolveSwitch = res
    rejectSwitch = rej
  })

  activationChain = activationChain.then(async () => {
    try {
      switching = true

      // Enforce exclusivity: stop a different active backend before restarting the target.
      if (activeBackend !== null && activeBackend !== backend) {
        await docker.stopContainer(profile.backends[activeBackend].containerName)
        activeBackend = null
      }

      const config = profile.backends[backend]
      // Force a fresh process: stop then start reclaims the CUDA allocator's held VRAM.
      await docker.stopContainer(config.containerName)
      await docker.startContainer(config.containerName)

      const ready = await docker.pollHealthz(config.healthzUrl, 2000, 180000)
      if (!ready) {
        try { await docker.stopContainer(config.containerName) } catch { /* best effort */ }
        throw new HttpError(408, "Backend did not become ready after restart")
      }

      activeBackend = backend
      switching = false
      resolveSwitch()
    } catch (err) {
      switching = false
      rejectSwitch(err)
    }
  })

  await switchDone
  return { ok: true }
})

await app.listen({ host: "0.0.0.0", port: 8090 })
