import fs from "node:fs/promises"
import path from "node:path"
import { nanoid } from "nanoid"
import type { FastifyInstance } from "fastify"
import { requireScope } from "../auth/auth-plugin.js"
import { ApiError } from "../errors.js"

const MAX_AUDIO_BYTES = 10 * 1024 * 1024 // 10MB
const MIN_DURATION_S = 3
const MAX_DURATION_S = 30
const MAX_NAME_LENGTH = 100

export async function registerVoiceProfileRoutes(app: FastifyInstance) {
  app.post("/v1/voice-profiles", async (request, reply) => {
    const apiKey = requireScope(request, "voice_clone")

    const parts = request.parts()
    let name: string | undefined
    let audioBytes: Buffer | undefined
    let audioExt = ".wav"

    for await (const part of parts) {
      if (part.type === "file") {
        const chunks: Buffer[] = []
        for await (const chunk of part.file) {
          chunks.push(Buffer.from(chunk))
        }
        audioBytes = Buffer.concat(chunks)
        const mime = part.mimetype
        audioExt = mime === "audio/mpeg" ? ".mp3" : mime === "audio/ogg" ? ".ogg" : ".wav"
      } else {
        if (part.fieldname === "name") {
          name = String(part.value)
        }
      }
    }

    if (!name || name.trim().length === 0) {
      throw new ApiError("name is required", 400, "invalid_request")
    }
    if (name.trim().length > MAX_NAME_LENGTH) {
      throw new ApiError(`name must be ${MAX_NAME_LENGTH} characters or fewer`, 400, "invalid_request")
    }
    if (!audioBytes || audioBytes.length === 0) {
      throw new ApiError("audio file is required", 400, "invalid_request")
    }
    if (audioBytes.length > MAX_AUDIO_BYTES) {
      throw new ApiError("audio file exceeds 10MB limit", 400, "invalid_request")
    }

    // Estimate duration from byte count — only reliable for raw PCM WAV (16 kHz mono 16-bit).
    // MP3 compression ratios vary, so skip the duration gate for MP3 uploads.
    let estimatedDurationSeconds: number
    if (audioExt === ".wav") {
      estimatedDurationSeconds = audioBytes.length / (16000 * 2)
      if (estimatedDurationSeconds < MIN_DURATION_S) {
        throw new ApiError(`Audio too short (minimum ${MIN_DURATION_S}s)`, 400, "invalid_request")
      }
      if (estimatedDurationSeconds > MAX_DURATION_S) {
        throw new ApiError(`Audio too long (maximum ${MAX_DURATION_S}s)`, 400, "invalid_request")
      }
    } else {
      // For MP3, store 0 as a sentinel; actual duration would require a media probe.
      estimatedDurationSeconds = 0
    }

    const profilesDir = app.config.voiceProfilesDir
    await fs.mkdir(profilesDir, { recursive: true })

    const id = `vpc_${nanoid(12)}`
    const audioPath = path.join(profilesDir, `${id}${audioExt}`)
    await fs.writeFile(audioPath, audioBytes)

    let referenceText: string | null = null
    try {
      const audioBuffer = await fs.readFile(audioPath)
      const formData = new FormData()
      formData.append("file", new Blob([audioBuffer], { type: "audio/wav" }), "reference.wav")
      formData.append("model", "Systran/faster-whisper-large-v3")
      const whisperResp = await fetch(
        `${app.config.whisperBaseUrl}/v1/audio/transcriptions`,
        { method: "POST", body: formData, signal: AbortSignal.timeout(10_000) },
      )
      if (whisperResp.ok) {
        const json = (await whisperResp.json()) as { text?: string }
        referenceText = json.text?.trim() || null
      }
    } catch {
      // non-fatal — reference text is optional
    }

    const profile = app.repos.voiceProfiles.create({
      projectId: apiKey.projectId,
      name: name.trim(),
      audioPath,
      durationSeconds: estimatedDurationSeconds,
      referenceText,
    })

    return reply.status(201).send({
      id: profile.id,
      name: profile.name,
      duration_seconds: profile.durationSeconds,
      created_at: profile.createdAt,
    })
  })

  app.get("/v1/voice-profiles", async (request) => {
    const apiKey = requireScope(request, "voice_clone")
    const profiles = app.repos.voiceProfiles.listByProject(apiKey.projectId)
    return {
      object: "list",
      data: profiles.map(p => ({
        id: p.id,
        name: p.name,
        duration_seconds: p.durationSeconds,
        created_at: p.createdAt,
      })),
    }
  })

  app.delete("/v1/voice-profiles/:id", async (request, reply) => {
    const apiKey = requireScope(request, "voice_clone")
    const { id } = request.params as { id: string }
    const profile = app.repos.voiceProfiles.find(id)
    if (!profile) throw new ApiError("Voice profile not found", 404, "not_found")
    if (profile.projectId !== apiKey.projectId) {
      throw new ApiError("Cannot delete another project's profile", 403, "forbidden")
    }
    app.repos.voiceProfiles.remove(id)
    await fs.unlink(profile.audioPath).catch((err: unknown) => {
      request.log.warn({ err, audioPath: profile.audioPath }, "failed to delete voice profile audio file")
    })
    return reply.status(204).send()
  })
}
