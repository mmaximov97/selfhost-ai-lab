import Docker from "dockerode"

export interface DockerControl {
  stopContainer(name: string): Promise<void>
  startContainer(name: string): Promise<void>
  pollHealthz(url: string, intervalMs?: number, timeoutMs?: number): Promise<boolean>
}

export function createDockerControl(): DockerControl {
  const docker = new Docker({ socketPath: "/var/run/docker.sock" })

  return {
    async stopContainer(name: string): Promise<void> {
      const container = docker.getContainer(name)
      try {
        await container.stop({ t: 10 })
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
  }
}
