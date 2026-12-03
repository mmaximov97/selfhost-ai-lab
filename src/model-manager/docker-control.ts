import Docker from "dockerode"

export interface DockerControl {
  stopContainer(name: string): Promise<void>
  startContainer(name: string): Promise<void>
  pollHealthz(url: string, intervalMs?: number, timeoutMs?: number): Promise<boolean>
  /**
   * Of the given container names, which are running — mapped to their
   * State.StartedAt. The value identifies the process: a name survives a
   * restart, StartedAt does not.
   */
  listRunning(names: string[]): Promise<Map<string, string>>
}

export interface ContainerInfo {
  Id: string
  Names?: string[]
}

/** Of `names`, those present in `infos`, mapped to their container id. */
export function pickRunning(infos: ContainerInfo[], names: string[]): Map<string, string> {
  const found = new Map<string, string>()
  for (const info of infos) {
    for (const raw of info.Names ?? []) {
      const name = raw.replace(/^\//, "")
      if (names.includes(name)) found.set(name, info.Id)
    }
  }
  return found
}

export function createDockerControl(): DockerControl {
  const docker = new Docker({ socketPath: "/var/run/docker.sock" })

  return {
    async stopContainer(name: string): Promise<void> {
      const container = docker.getContainer(name)
      try {
        // 30s, not docker's default 10: speaches that has loaded and unloaded
        // large-v3 tears down its CUDA context for >10s after SIGTERM. With 10s
        // dockerd SIGKILLs it (exit 137) and the monitor reports an eviction as a
        // crash (2026-08-28). A fresh speaches exits in ~2.5s either way.
        await container.stop({ t: 30 })
      } catch (err: unknown) {
        // 304 = container already stopped — not an error
        if ((err as { statusCode?: number }).statusCode !== 304) throw err
      }
    },

    async startContainer(name: string): Promise<void> {
      const container = docker.getContainer(name)
      try {
        await container.start()
      } catch (err: unknown) {
        // 304 = container already running — not an error
        if ((err as { statusCode?: number }).statusCode !== 304) throw err
      }
    },

    async pollHealthz(
      url: string,
      intervalMs = 2000,
      timeoutMs = 60000,
    ): Promise<boolean> {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(1500) })
          if (res.ok) return true
        } catch {
          // not ready yet
        }
        await new Promise(r => setTimeout(r, intervalMs))
      }
      return false
    },

    async listRunning(names: string[]): Promise<Map<string, string>> {
      const infos = await docker.listContainers({ all: false })
      const byName = pickRunning(infos as ContainerInfo[], names)
      const started = new Map<string, string>()
      for (const [name, id] of byName) {
        try {
          const details = await docker.getContainer(id).inspect()
          started.set(name, details.State?.StartedAt ?? "")
        } catch {
          // Raced with removal — treat as not running.
        }
      }
      return started
    },
  }
}
