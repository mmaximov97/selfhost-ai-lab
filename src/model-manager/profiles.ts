import type { GpuProbe } from "./gpu-probe.js"

export type Backend = "llama" | "fish" | "speaches" | "qwen"
export type ProfileName = "constrained_gpu" | "unified_memory"
export type Workload = "chat" | "transcribe" | "diarize" | "tts" | "speech"

export interface WorkloadCost {
  /** Max VRAM in flight. Decides admission — exceed it and the workload OOMs. */
  peakMb: number
  /** VRAM still held after the workload ends. Decides what the process occupies. */
  retainedMb: number
}

export interface BackendConfig {
  containerName: string
  healthzUrl: string
  /**
   * Card this backend runs on (nvidia UUID from `nvidia-smi -L`), from <BACKEND>_GPU.
   * Backends on the same card share one VRAM budget and evict each other; backends
   * on different cards never do. Unset = the default pool, which reads the first
   * card — exactly the one-GPU behaviour.
   */
  gpu?: string
  /**
   * Declared cost per workload, measured on a fresh process at the largest
   * permitted input. A workload absent here is NOT leasable — the manager
   * refuses rather than guessing.
   */
  workloads: Partial<Record<Workload, WorkloadCost>>
}

export interface HardwareProfile {
  name: ProfileName
  totalVramMb: number | "auto"
  headroomMb: number
  backends: Record<Backend, BackendConfig>
}

export interface ResolvedProfile extends Omit<HardwareProfile, "totalVramMb"> {
  totalVramMb: number
}

const num = (v: string | undefined, fallback: number): number => {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

/**
 * A workload is declared only when BOTH prices are known. A peak without a
 * retained (or vice versa) is not a price, and half a price is worse than none:
 * it would let the manager admit work it cannot account for.
 */
const cost = (
  peak: string | undefined,
  retained: string | undefined,
  fallback?: WorkloadCost,
): WorkloadCost | undefined => {
  const p = Number(peak)
  const r = Number(retained)
  if (Number.isFinite(p) && Number.isFinite(r)) return { peakMb: p, retainedMb: r }
  return fallback
}

export function loadProfile(env: NodeJS.ProcessEnv = process.env): HardwareProfile {
  const name = (env.MODEL_MANAGER_PROFILE ?? "constrained_gpu") as ProfileName
  return {
    name,
    totalVramMb: env.GPU_TOTAL_VRAM_MB ? num(env.GPU_TOTAL_VRAM_MB, 6144) : "auto",
    headroomMb: num(env.GPU_HEADROOM_MB, 512),
    backends: {
      // All defaults measured on the box 2026-07-17 by polling nvidia-smi during
      // the workload, on a fresh process, at the largest permitted input (120s
      // chunk for transcribe). Absolute card MiB. Env overrides for other hosts.
      llama: {
        containerName: env.LLAMA_CONTAINER ?? "ai-lab-llama-1",
        healthzUrl: env.LLAMA_HEALTHZ_URL ?? "http://llama:8080/health",
        gpu: env.LLAMA_GPU || undefined,
        // 128k KV cache is pre-allocated at load, so a request adds only ~10 MiB.
        workloads: { chat: cost(env.LLAMA_CHAT_PEAK_MB, env.LLAMA_CHAT_RETAINED_MB,
          { peakMb: 4022, retainedMb: 4012 }) },
      },
      fish: {
        containerName: env.FISH_CONTAINER ?? "ai-lab-fish-speech-1",
        healthzUrl: env.FISH_HEALTHZ_URL ?? "http://fish-speech:8080/v1/health",
        gpu: env.FISH_GPU || undefined,
        // ai-lab-fish-speech-1 does not exist on the box — undeclared, un-leasable
        // until it is created and measured.
        workloads: { speech: cost(env.FISH_SPEECH_PEAK_MB, env.FISH_SPEECH_RETAINED_MB) },
      },
      qwen: {
        containerName: env.QWEN_CONTAINER ?? "ai-lab-qwen-tts-1",
        healthzUrl: env.QWEN_HEALTHZ_URL ?? "http://qwen-tts:8100/healthz",
        gpu: env.QWEN_GPU || undefined,
        // Measured 2026-07-30 by sampling nvidia-smi at 10 Hz during a clone of a
        // 20 s reference, bf16 + sdpa, on a fresh process. These are card figures:
        // torch.cuda.max_memory_allocated reported 3346 MiB for the same run, about
        // 860 MiB short of the truth (CUDA context + allocator reserves).
        workloads: { speech: cost(env.QWEN_SPEECH_PEAK_MB, env.QWEN_SPEECH_RETAINED_MB,
          { peakMb: 4208, retainedMb: 2280 }) },
      },
      speaches: {
        containerName: env.SPEACHES_CONTAINER ?? "ai-lab-speaches-1",
        healthzUrl: env.SPEACHES_HEALTHZ_URL ?? "http://speaches:8000/health",
        gpu: env.SPEACHES_GPU || undefined,
        workloads: {
          // Input-size dependent: a short clip peaks ~1999, a 120s chunk peaks 4866.
          transcribe: cost(env.SPEACHES_TRANSCRIBE_PEAK_MB, env.SPEACHES_TRANSCRIBE_RETAINED_MB,
            { peakMb: 4866, retainedMb: 2082 }),
          // ONNX models unloaded after → retained collapses to 86.
          diarize: cost(env.SPEACHES_DIARIZE_PEAK_MB, env.SPEACHES_DIARIZE_RETAINED_MB,
            { peakMb: 4350, retainedMb: 86 }),
          // Piper is tiny.
          tts: cost(env.SPEACHES_TTS_PEAK_MB, env.SPEACHES_TTS_RETAINED_MB,
            { peakMb: 222, retainedMb: 222 }),
        },
      },
    },
  }
}

export async function resolveProfile(
  profile: HardwareProfile,
  gpu: GpuProbe,
): Promise<ResolvedProfile> {
  if (typeof profile.totalVramMb === "number") {
    return { ...profile, totalVramMb: profile.totalVramMb }
  }
  const { totalMb } = await gpu.read()
  return { ...profile, totalVramMb: totalMb }
}

/**
 * How long an acquire may park before NoVramError. Synchronous callers (piper TTS)
 * have a person waiting and a fallback of their own, so they fail
 * fast; job workloads would rather wait out a GPU borrowed by training than fail.
 * Job waits stay under undici's 300 s headers timeout on the client's fetch.
 */
export function leaseWaitTimeoutMs(workload: Workload, env: NodeJS.ProcessEnv = process.env): number {
  return workload === "tts"
    ? num(env.LEASE_WAIT_TIMEOUT_MS, 30_000)
    : num(env.LEASE_JOB_WAIT_TIMEOUT_MS, 240_000)
}

/** Default pool key: backends with no <BACKEND>_GPU share the unpinned probe. */
export const DEFAULT_POOL = ""

/**
 * Backends grouped by card. One group per distinct `gpu`; each gets its own
 * probe, budget and eviction order. With nothing pinned there is a single
 * group holding every backend — today's one-GPU setup, unchanged.
 */
export function gpuPools(profile: HardwareProfile): Map<string, Backend[]> {
  const pools = new Map<string, Backend[]>()
  for (const [backend, config] of Object.entries(profile.backends) as Array<[Backend, BackendConfig]>) {
    const key = config.gpu ?? DEFAULT_POOL
    pools.set(key, [...(pools.get(key) ?? []), backend])
  }
  return pools
}
