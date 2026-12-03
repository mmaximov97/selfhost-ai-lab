import { z } from "zod";

const envSchema = z.object({
  AI_LAB_HOST: z.string().default("0.0.0.0"),
  AI_LAB_PORT: z.coerce.number().int().positive().default(8080),
  AI_LAB_DATABASE_PATH: z.string().default("data/ai-lab.db"),
  AI_LAB_REDIS_URL: z.string().default("redis://localhost:6379"),
  AI_LAB_ADMIN_BOOTSTRAP_KEY: z.string().min(8),
  LLAMA_BASE_URL: z.string().url().default("http://localhost:8081"),
  WHISPER_BASE_URL: z.string().url().default("http://localhost:8082"),
  S1MINI_BASE_URL: z.string().url().default("http://localhost:8091"),
  PIPER_BASE_URL: z.string().url().default("http://localhost:8083"),
  VOICE_CLONE_ENABLED: z.enum(["true", "false"]).default("false"),
  DEBUG_LOG_PROMPTS: z.enum(["true", "false"]).default("false"),
  MODEL_MANAGER_URL: z.string().url().default("http://model-manager:8090"),
  QWEN_TTS_BASE_URL: z.string().url().default("http://qwen-tts:8100"),
  FISH_SPEECH_BASE_URL: z.string().url().default("http://fish-speech:8080"),
  MODEL_MANAGER_PROFILE: z
    .enum(["constrained_gpu", "unified_memory"])
    .default("constrained_gpu"),
  LLAMA_NGL: z.coerce.number().int().nonnegative().default(33),
  AI_LAB_VOICE_PROFILES_DIR: z.string().default("data/voice-profiles"),
  AI_LAB_UPLOADS_DIR: z.string().default("data/uploads"),
});

export interface AppConfig {
  host: string;
  port: number;
  databasePath: string;
  redisUrl: string;
  adminBootstrapKey: string;
  llamaBaseUrl: string;
  whisperBaseUrl: string;
  s1MiniBaseUrl: string;
  piperBaseUrl: string;
  voiceCloneEnabled: boolean;
  debugLogPrompts: boolean;
  modelManagerUrl: string;
  qwenTtsBaseUrl: string;
  fishSpeechBaseUrl: string;
  modelManagerProfile: "constrained_gpu" | "unified_memory";
  llamaNgl: number;
  voiceProfilesDir: string;
  uploadsDir: string;
}

export function parseConfig(
  env: Record<string, string | undefined> = process.env
): AppConfig {
  const parsed = envSchema.parse(env);
  return {
    host: parsed.AI_LAB_HOST,
    port: parsed.AI_LAB_PORT,
    databasePath: parsed.AI_LAB_DATABASE_PATH,
    redisUrl: parsed.AI_LAB_REDIS_URL,
    adminBootstrapKey: parsed.AI_LAB_ADMIN_BOOTSTRAP_KEY,
    llamaBaseUrl: parsed.LLAMA_BASE_URL,
    whisperBaseUrl: parsed.WHISPER_BASE_URL,
    s1MiniBaseUrl: parsed.S1MINI_BASE_URL,
    piperBaseUrl: parsed.PIPER_BASE_URL,
    voiceCloneEnabled: parsed.VOICE_CLONE_ENABLED === "true",
    debugLogPrompts: parsed.DEBUG_LOG_PROMPTS === "true",
    modelManagerUrl: parsed.MODEL_MANAGER_URL,
    qwenTtsBaseUrl: parsed.QWEN_TTS_BASE_URL,
    fishSpeechBaseUrl: parsed.FISH_SPEECH_BASE_URL,
    modelManagerProfile: parsed.MODEL_MANAGER_PROFILE,
    llamaNgl: parsed.LLAMA_NGL,
    voiceProfilesDir: parsed.AI_LAB_VOICE_PROFILES_DIR,
    uploadsDir: parsed.AI_LAB_UPLOADS_DIR,
  };
}

export const loadConfig = parseConfig;
