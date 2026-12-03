import { execFile } from "node:child_process"
import { promisify } from "node:util"

const execFileAsync = promisify(execFile)

export interface GpuMemory {
  totalMb: number
  usedMb: number
  freeMb: number
}

export interface GpuProbe {
  read(): Promise<GpuMemory>
}

export function parseGpuMemory(stdout: string): GpuMemory {
  const line = stdout.trim().split("\n")[0] ?? ""
  const parts = line.split(",").map(p => Number(p.trim()))
  if (parts.length !== 3 || parts.some(n => !Number.isFinite(n))) {
    throw new Error(`Unparseable nvidia-smi output: ${JSON.stringify(stdout)}`)
  }
  const [totalMb, usedMb, freeMb] = parts as [number, number, number]
  return { totalMb, usedMb, freeMb }
}

/**
 * `gpuId` (a UUID such as GPU-4e02…, or an index) pins the reading to one card.
 * Without it nvidia-smi lists every card and parseGpuMemory takes the first —
 * fine on a one-GPU host, wrong on two: index 0 follows PCI bus order, not
 * whichever card the backends actually run on.
 */
export function createGpuProbe(gpuId?: string): GpuProbe {
  return {
    async read(): Promise<GpuMemory> {
      const { stdout } = await execFileAsync("nvidia-smi", [
        ...(gpuId ? ["-i", gpuId] : []),
        "--query-gpu=memory.total,memory.used,memory.free",
        "--format=csv,noheader,nounits",
      ])
      return parseGpuMemory(stdout)
    },
  }
}
