import fs from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireScope } from "../auth/auth-plugin.js";
import { PiperClient } from "../clients/piper-client.js";
import { WhisperClient } from "../clients/whisper-client.js";
import { ApiError, statusCodeOf } from "../errors.js";
import { createQueuedJob } from "../jobs/job-service.js";
import { mergeTranscriptWithDiarization } from "../jobs/diarization.js";
import { recordUsage } from "../usage/usage-service.js";
import { readMultipartForm } from "./multipart.js";

const ASYNC_UPLOAD_SIZE_LIMIT = 2 * 1024 * 1024 * 1024; // 2 GB

// Was a Set of XTTS-only models, then a provider map. Only qwen serves cloning
// now, but it stays a map: the shape is what the retirement check below leans on.
const CLONE_MODELS = new Map<string, "qwen">([
  ["local/qwen-tts", "qwen"],
]);

// Retired 2026-08-23 with the xtts backend. Named explicitly because dropping the
// entry alone would let `local/xtts` fall through to the sync piper path and fail
// as an unknown speaches voice, which tells the caller nothing about the move.
const RETIRED_MODELS = new Map<string, string>([["local/xtts", "local/qwen-tts"]]);

const speechSchema = z.object({
  model: z.string().default("local/piper"),
  voice: z.string().min(1),
  input: z.string().min(1).max(5000),
  response_format: z.string().optional(),
  language: z.string().optional(),
  speed: z.number().min(0.5).max(2).optional(),
  temperature: z.number().min(0).max(1).optional(),
  repetition_penalty: z.number().positive().optional(),
});

function parseSpeechRequest(body: unknown): z.infer<typeof speechSchema> {
  const parsed = speechSchema.safeParse(body);
  if (!parsed.success) {
    throw new ApiError("Invalid speech request", 400, "invalid_request");
  }

  return parsed.data;
}

export async function registerAudioRoutes(app: FastifyInstance) {
  const whisper = new WhisperClient(app.config.whisperBaseUrl);
  const piper = new PiperClient(app.config.piperBaseUrl);

  app.post("/v1/audio/transcriptions", async (request) => {
    const apiKey = requireScope(request, "stt");
    const started = Date.now();

    const { form, fields } = await readMultipartForm(request);

    const model = fields.get("model") ?? "local/whisper";

    if (app.modelManager) {
      const mmStatus = await app.modelManager.status();
      if (!mmStatus.active_backends.includes("speaches")) {
        throw new ApiError(
          "STT backend is not active. Use POST /v1/audio/transcriptions/async instead.",
          503,
          "backend_unavailable",
        );
      }
    }
    const diarize = fields.get("diarize") === "true";
    if (diarize) form.set("response_format", "verbose_json");

    try {
      const transcribeResult = await whisper.transcribe(form);

      let result: { text: string; segments?: ReturnType<typeof mergeTranscriptWithDiarization> };
      if (diarize) {
        const fileBlob = form.get("file") as File;
        const diarizeForm = new FormData();
        diarizeForm.append("file", fileBlob);
        const diarizationSegments = await whisper.diarize(diarizeForm);
        result = {
          text: transcribeResult.text,
          segments: mergeTranscriptWithDiarization(transcribeResult.segments, diarizationSegments),
        };
      } else {
        result = { text: transcribeResult.text };
      }

      recordUsage(app.repos, {
        projectId: apiKey.projectId,
        apiKeyId: apiKey.id,
        endpoint: "/v1/audio/transcriptions",
        model,
        durationMs: Date.now() - started,
        statusCode: 200,
      });
      return result;
    } catch (error) {
      recordUsage(app.repos, {
        projectId: apiKey.projectId,
        apiKeyId: apiKey.id,
        endpoint: "/v1/audio/transcriptions",
        model,
        durationMs: Date.now() - started,
        statusCode: statusCodeOf(error),
      });
      throw error;
    }
  });

  app.post(
    "/v1/audio/transcriptions/async",
    { bodyLimit: ASYNC_UPLOAD_SIZE_LIMIT },
    async (request, reply) => {
      const apiKey = requireScope(request, "stt");
      const uploadsDir = app.config.uploadsDir;
      await fs.mkdir(uploadsDir, { recursive: true });

      let filePath: string | undefined;
      let language: string | undefined;
      let model: string | undefined;
      let diarize: boolean | undefined;
      let filename = "upload.bin";

      for await (const part of request.parts({ limits: { fileSize: ASYNC_UPLOAD_SIZE_LIMIT } })) {
        if (part.type === "file") {
          const ext = path.extname(part.filename || "upload.bin") || ".bin";
          filename = part.filename || `upload${ext}`;
          // temp name; job ID assigned below, rename not needed since path is stored in job
          const tmpName = `tmp_${Date.now()}_${Math.random().toString(36).slice(2)}${ext}`;
          filePath = path.join(uploadsDir, tmpName);
          const writeStream = (await import("node:fs")).createWriteStream(filePath);
          await new Promise<void>((resolve, reject) => {
            part.file.pipe(writeStream);
            part.file.on("end", resolve);
            part.file.on("error", reject);
            writeStream.on("error", reject);
          });
        } else {
          const value = String(part.value);
          if (part.fieldname === "language") language = value;
          if (part.fieldname === "model") model = value;
          if (part.fieldname === "diarize") diarize = value === "true";
        }
      }

      if (!filePath) throw new ApiError("No audio file provided", 400, "invalid_request");

      const job = await createQueuedJob(
        app.repos,
        app.jobQueue,
        apiKey.projectId,
        apiKey.id,
        "audio.transcription",
        { filePath, filename, language, model, diarize },
      );

      recordUsage(app.repos, {
        projectId: apiKey.projectId,
        apiKeyId: apiKey.id,
        endpoint: "/v1/audio/transcriptions/async",
        model: model ?? "local/whisper",
        durationMs: 0,
        statusCode: 202,
      });

      return reply.status(202).send({
        id: job.id,
        object: "job",
        type: job.type,
        status: job.status,
        created_at: job.createdAt,
      });
    },
  );

  app.post("/v1/audio/speech", async (request, reply) => {
    const apiKey = requireScope(request, "tts");
    const payload = parseSpeechRequest(request.body);

    const replacement = RETIRED_MODELS.get(payload.model);
    if (replacement) {
      throw new ApiError(
        `${payload.model} has been retired — use ${replacement} with a vpc_ voice profile`,
        400,
        "invalid_request",
      );
    }

    const provider = CLONE_MODELS.get(payload.model);
    if (provider) {
      let speakerWav = payload.voice;
      let voiceId: string | undefined;
      if (payload.voice.startsWith("vpc_")) {
        requireScope(request, "voice_clone");
        const profile = app.repos.voiceProfiles.find(payload.voice);
        if (!profile) {
          throw new ApiError("Voice profile not found", 404, "not_found");
        }
        if (profile.projectId !== apiKey.projectId) {
          throw new ApiError("Cannot use another project's voice profile", 403, "forbidden");
        }
        speakerWav = profile.audioPath;
        voiceId = profile.id;
      } else if (provider === "qwen") {
        // The retired xtts shipped built-in speakers ("male", "calm_female", …).
        // Qwen has no equivalent, so silently substituting one would hand back a
        // stranger's voice.
        throw new ApiError(
          "local/qwen-tts requires a voice profile — pass a vpc_ voice id",
          400,
          "invalid_request",
        );
      }

      const job = await createQueuedJob(
        app.repos,
        app.jobQueue,
        apiKey.projectId,
        apiKey.id,
        "audio.speech",
        {
          provider,
          voice_id: voiceId,
          speaker_wav: speakerWav,
          input: payload.input,
          language: payload.language ?? "ru",
          speed: payload.speed,
          temperature: payload.temperature,
          repetition_penalty: payload.repetition_penalty,
          response_format: "wav",
        },
      );

      recordUsage(app.repos, {
        projectId: apiKey.projectId,
        apiKeyId: apiKey.id,
        endpoint: "/v1/audio/speech",
        model: payload.model,
        inputCharacters: payload.input.length,
        durationMs: 0,
        statusCode: 202,
      });

      return reply.status(202).send({
        id: job.id,
        object: "job",
        type: job.type,
        status: job.status,
        created_at: job.createdAt,
      });
    }

    const started = Date.now();
    try {
      const result = app.modelManager
        ? await app.modelManager.withLease("speaches", "tts", () => piper.synthesize(payload))
        : await piper.synthesize(payload);
      recordUsage(app.repos, {
        projectId: apiKey.projectId,
        apiKeyId: apiKey.id,
        endpoint: "/v1/audio/speech",
        model: payload.model,
        inputCharacters: payload.input.length,
        durationMs: Date.now() - started,
        statusCode: 200,
      });
      reply.header("content-type", result.contentType);
      return result.bytes;
    } catch (error) {
      recordUsage(app.repos, {
        projectId: apiKey.projectId,
        apiKeyId: apiKey.id,
        endpoint: "/v1/audio/speech",
        model: payload.model,
        inputCharacters: payload.input.length,
        durationMs: Date.now() - started,
        statusCode: statusCodeOf(error),
      });
      throw error;
    }
  });
}
