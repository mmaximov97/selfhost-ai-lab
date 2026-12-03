import { z } from "zod"

export const chatCompletionJobSchema = z.object({
  model: z.string(),
  messages: z.array(z.object({ role: z.string(), content: z.string() })),
  stream: z.boolean().optional(),
  max_tokens: z.number().optional(),
  temperature: z.number().optional(),
  response_format: z.unknown().optional(),
})

export const voiceCloneSpeechSchema = z.object({
  voice_id: z.string(),
  input: z.string().min(1).max(5000),
  language: z.string().default("ru"),
  provider: z.enum(["fish", "qwen"]).default("qwen"),
  response_format: z.enum(["wav", "mp3"]).default("wav"),
})

export const audioSpeechSchema = z.object({
  provider: z.enum(["qwen"]).default("qwen"),
  // Present when the request named a vpc_ profile. Qwen needs the profile row for
  // its reference text, and needs somewhere to persist a lazily filled one — hence
  // the id rather than the text itself. Required: qwen is the only speech backend
  // left and it has no built-in speakers.
  voice_id: z.string().optional(),
  speaker_wav: z.string().min(1),
  input: z.string().min(1).max(5000),
  language: z.string().default("ru"),
  speed: z.number().min(0.5).max(2).optional(),
  temperature: z.number().min(0).max(1).optional(),
  repetition_penalty: z.number().positive().optional(),
  response_format: z.enum(["wav"]).default("wav"),
})

export const jobCreateSchema = z.object({
  type: z.enum([
    "chat.completion",
    "audio.transcription",
    "audio.speech",
    "voice.clone.speech",
  ]),
  request: z.record(z.string(), z.unknown()),
})
