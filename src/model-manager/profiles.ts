export type Backend = "llama" | "xtts" | "fish" | "speaches"
export type ProfileName = "constrained_gpu" | "unified_memory"

export interface BackendConfig {
  containerName: string
  healthzUrl: string
}

export interface HardwareProfile {
  name: ProfileName
  strategy: "exclusive" | "concurrent"
  backends: Record<Backend, BackendConfig>
}

export function loadProfile(env: NodeJS.ProcessEnv = process.env): HardwareProfile {
  const name = (env.MODEL_MANAGER_PROFILE ?? "constrained_gpu") as ProfileName
  return {
    name,
    strategy: name === "unified_memory" ? "concurrent" : "exclusive",
    backends: {
      llama: {
        containerName: env.LLAMA_CONTAINER ?? "ai-lab-llama-1",
        healthzUrl: env.LLAMA_HEALTHZ_URL ?? "http://llama:8081/health",
      },
      xtts: {
        containerName: env.XTTS_CONTAINER ?? "ai-lab-xtts-1",
        healthzUrl: env.XTTS_HEALTHZ_URL ?? "http://xtts:8082/docs",
      },
      fish: {
        containerName: env.FISH_CONTAINER ?? "ai-lab-fish-speech-1",
        healthzUrl: env.FISH_HEALTHZ_URL ?? "http://fish-speech:8080/v1/health",
      },
      speaches: {
        containerName: env.SPEACHES_CONTAINER ?? "ai-lab-speaches-1",
        healthzUrl: env.SPEACHES_HEALTHZ_URL ?? "http://speaches:8000/health",
      },
    },
  }
}
