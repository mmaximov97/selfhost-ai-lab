import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApiKey } from "../src/auth/api-keys.js";
import { SYNC_AUDIO_UPLOAD_FILE_LIMIT_BYTES, buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { makeFakePiperServer, makeFakeWhisperServer } from "./helpers/fake-backends.js";
import type { ModelManagerClient } from "../src/clients/model-manager-client.js";

function multipartBody(parts: Array<{ name: string; value: string } | {
  name: string;
  filename: string;
  contentType: string;
  bytes: Uint8Array;
}>) {
  const boundary = "----ai-lab-test-boundary";
  const chunks: Buffer[] = [];

  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`));
    if ("filename" in part) {
      chunks.push(
        Buffer.from(
          [
            `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"`,
            `Content-Type: ${part.contentType}`,
            "",
            "",
          ].join("\r\n"),
        ),
      );
      chunks.push(Buffer.from(part.bytes));
      chunks.push(Buffer.from("\r\n"));
    } else {
      chunks.push(
        Buffer.from(
          [
            `Content-Disposition: form-data; name="${part.name}"`,
            "",
            part.value,
            "",
          ].join("\r\n"),
        ),
      );
    }
  }

  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return {
    body: Buffer.concat(chunks),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe("audio routes", () => {
  let gateway: Awaited<ReturnType<typeof buildApp>> | undefined;
  let whisper: Awaited<ReturnType<typeof makeFakeWhisperServer>> | undefined;
  let piper: Awaited<ReturnType<typeof makeFakePiperServer>> | undefined;

  afterEach(async () => {
    await gateway?.close();
    await whisper?.app.close();
    await piper?.app.close();
    gateway = undefined;
    whisper = undefined;
    piper = undefined;
  });

  it("transcribes OpenAI-compatible multipart audio", async () => {
    whisper = await makeFakeWhisperServer();
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        WHISPER_BASE_URL: whisper.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("audio");
    const key = createApiKey("audio key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });
    const payload = multipartBody([
      { name: "model", value: "local/whisper-small" },
      { name: "response_format", value: "json" },
      {
        name: "file",
        filename: "voice.ogg",
        contentType: "audio/ogg",
        bytes: new Uint8Array([1, 2, 3]),
      },
    ]);

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/transcriptions",
      headers: {
        authorization: `Bearer ${key.plaintext}`,
        "content-type": payload.contentType,
      },
      payload: payload.body,
    });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ text: "recognized speech" });
    expect(gateway.repos.usage.list()).toMatchObject([
      {
        endpoint: "/v1/audio/transcriptions",
        model: "local/whisper-small",
        statusCode: 200,
      },
    ]);
  });

  it("preserves repeated multipart fields and files for transcription", async () => {
    whisper = await makeFakeWhisperServer();
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        WHISPER_BASE_URL: whisper.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("audio-duplicates");
    const key = createApiKey("audio key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });
    const payload = multipartBody([
      { name: "model", value: "local/whisper-small" },
      { name: "hint", value: "alpha" },
      { name: "hint", value: "beta" },
      {
        name: "file",
        filename: "voice-a.ogg",
        contentType: "audio/ogg",
        bytes: new Uint8Array([1, 2, 3]),
      },
      {
        name: "file",
        filename: "voice-b.ogg",
        contentType: "audio/ogg",
        bytes: new Uint8Array([4, 5, 6]),
      },
    ]);

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/transcriptions",
      headers: {
        authorization: `Bearer ${key.plaintext}`,
        "content-type": payload.contentType,
      },
      payload: payload.body,
    });

    expect(res.statusCode).toBe(200);
    expect(whisper.requests).toEqual([
      {
        model: "local/whisper-small",
        responseFormat: "",
        files: [
          { filename: "voice-a.ogg", type: "audio/ogg", bytes: [1, 2, 3] },
          { filename: "voice-b.ogg", type: "audio/ogg", bytes: [4, 5, 6] },
        ],
        hints: ["alpha", "beta"],
      },
    ]);
  });

  it("records usage when transcription backend fails after authentication", async () => {
    whisper = await makeFakeWhisperServer({ status: 500 });
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        WHISPER_BASE_URL: whisper.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("audio-backend-failure");
    const key = createApiKey("audio key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });
    const payload = multipartBody([
      { name: "model", value: "local/whisper-small" },
      {
        name: "file",
        filename: "voice.ogg",
        contentType: "audio/ogg",
        bytes: new Uint8Array([1, 2, 3]),
      },
    ]);

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/transcriptions",
      headers: {
        authorization: `Bearer ${key.plaintext}`,
        "content-type": payload.contentType,
      },
      payload: payload.body,
    });

    expect(res.statusCode).toBe(503);
    expect(gateway.repos.usage.list()).toMatchObject([
      {
        endpoint: "/v1/audio/transcriptions",
        model: "local/whisper-small",
        statusCode: 503,
      },
    ]);
  });

  it("rejects oversized synchronous transcription uploads before forwarding", async () => {
    whisper = await makeFakeWhisperServer();
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        WHISPER_BASE_URL: whisper.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("audio-oversized");
    const key = createApiKey("audio key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });
    const payload = multipartBody([
      { name: "model", value: "local/whisper-small" },
      {
        name: "file",
        filename: "too-large.ogg",
        contentType: "audio/ogg",
        bytes: new Uint8Array(SYNC_AUDIO_UPLOAD_FILE_LIMIT_BYTES + 1),
      },
    ]);

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/transcriptions",
      headers: {
        authorization: `Bearer ${key.plaintext}`,
        "content-type": payload.contentType,
      },
      payload: payload.body,
    });

    expect(res.statusCode).toBe(413);
    expect(whisper.requests).toEqual([]);
    expect(gateway.repos.usage.count()).toBe(0);
  });

  it("returns 503 when model-manager is active but speaches is not the active backend", async () => {
    whisper = await makeFakeWhisperServer();
    const fakeModelManager = {
      status: async () => ({ profile: "constrained_gpu" as const, active_backends: ["llama" as const], switching: false }),
      activate: async () => {},
    } as unknown as ModelManagerClient;
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        WHISPER_BASE_URL: whisper.baseUrl,
      }),
      modelManager: fakeModelManager,
    });
    const project = gateway.repos.projects.create("stt-backend-inactive");
    const key = createApiKey("stt key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });
    const payload = multipartBody([
      { name: "model", value: "local/whisper-small" },
      { name: "file", filename: "voice.ogg", contentType: "audio/ogg", bytes: new Uint8Array([1, 2, 3]) },
    ]);

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/transcriptions",
      headers: { authorization: `Bearer ${key.plaintext}`, "content-type": payload.contentType },
      payload: payload.body,
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: "backend_unavailable" } });
    expect(whisper.requests).toEqual([]);
    expect(gateway.repos.usage.count()).toBe(0);
  });

  it("rejects transcription when key lacks stt scope", async () => {
    whisper = await makeFakeWhisperServer();
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        WHISPER_BASE_URL: whisper.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("no-stt");
    const key = createApiKey("tts key", ["tts"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });
    const payload = multipartBody([
      { name: "model", value: "local/whisper-small" },
      {
        name: "file",
        filename: "voice.ogg",
        contentType: "audio/ogg",
        bytes: new Uint8Array([1, 2, 3]),
      },
    ]);

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/transcriptions",
      headers: {
        authorization: `Bearer ${key.plaintext}`,
        "content-type": payload.contentType,
      },
      payload: payload.body,
    });

    expect(res.statusCode).toBe(403);
    expect(gateway.repos.usage.count()).toBe(0);
  });

  it("synthesizes OpenAI-compatible speech", async () => {
    piper = await makeFakePiperServer();
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        PIPER_BASE_URL: piper.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("tts");
    const key = createApiKey("tts key", ["tts"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/speech",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: {
        model: "local/piper",
        voice: "en_US-lessac-medium",
        input: "hello",
        response_format: "wav",
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("audio/wav");
    expect(res.body).toContain("RIFF");
    expect(gateway.repos.usage.list()).toMatchObject([
      {
        endpoint: "/v1/audio/speech",
        model: "local/piper",
        inputCharacters: 5,
        statusCode: 200,
      },
    ]);
  });

  it("returns 503 when Piper TTS requested but speaches is not the active backend", async () => {
    piper = await makeFakePiperServer();
    const fakeModelManager = {
      status: async () => ({ profile: "constrained_gpu" as const, active_backends: ["llama" as const], switching: false }),
      activate: async () => {},
    } as unknown as ModelManagerClient;
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        PIPER_BASE_URL: piper.baseUrl,
      }),
      modelManager: fakeModelManager,
    });
    const project = gateway.repos.projects.create("tts-backend-inactive");
    const key = createApiKey("tts key", ["tts"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/speech",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { model: "local/piper", voice: "en_US-lessac-medium", input: "hello", response_format: "wav" },
    });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toMatchObject({ error: { code: "backend_unavailable" } });
    expect(piper.requests).toEqual([]);
    expect(gateway.repos.usage.count()).toBe(0);
  });

  it("forwards speech response format to the TTS backend", async () => {
    piper = await makeFakePiperServer();
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        PIPER_BASE_URL: piper.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("tts-format");
    const key = createApiKey("tts key", ["tts"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/speech",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: {
        model: "local/piper",
        voice: "en_US-lessac-medium",
        input: "hello",
        response_format: "mp3",
      },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toContain("audio/mpeg");
    expect(piper.requests).toMatchObject([{ response_format: "mp3" }]);
  });

  it("records usage when speech backend fails after authentication", async () => {
    piper = await makeFakePiperServer({ status: 500 });
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        PIPER_BASE_URL: piper.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("tts-backend-failure");
    const key = createApiKey("tts key", ["tts"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/speech",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: {
        model: "local/piper",
        voice: "en_US-lessac-medium",
        input: "hello",
        response_format: "wav",
      },
    });

    expect(res.statusCode).toBe(503);
    expect(gateway.repos.usage.list()).toMatchObject([
      {
        endpoint: "/v1/audio/speech",
        model: "local/piper",
        inputCharacters: 5,
        statusCode: 503,
      },
    ]);
  });

  it("rejects speech when key lacks tts scope", async () => {
    piper = await makeFakePiperServer();
    gateway = await buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
        PIPER_BASE_URL: piper.baseUrl,
      }),
    });
    const project = gateway.repos.projects.create("no-tts");
    const key = createApiKey("stt key", ["stt"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/speech",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: {
        model: "local/piper",
        voice: "en_US-lessac-medium",
        input: "hello",
        response_format: "wav",
      },
    });

    expect(res.statusCode).toBe(403);
    expect(gateway.repos.usage.count()).toBe(0);
  });

  async function makeSpeechGateway() {
    return buildApp({
      logger: false,
      config: loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
        AI_LAB_DATABASE_PATH: ":memory:",
      }),
    });
  }

  it("enqueues an audio.speech job for model=local/xtts with a built-in speaker", async () => {
    gateway = await makeSpeechGateway();
    const project = gateway.repos.projects.create("xtts");
    const key = createApiKey("tts key", ["tts"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/speech",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { model: "local/xtts", voice: "female_calm", input: "Привет", temperature: 0.8 },
    });

    expect(res.statusCode).toBe(202);
    const body = res.json();
    expect(body).toMatchObject({ object: "job", type: "audio.speech", status: "queued" });
    const stored = gateway.repos.jobs.find(body.id);
    expect(stored?.request).toMatchObject({
      provider: "xtts", speaker_wav: "female_calm", input: "Привет", language: "ru", temperature: 0.8,
    });
    expect(gateway.repos.usage.list()).toMatchObject([
      { endpoint: "/v1/audio/speech", model: "local/xtts", inputCharacters: 6, statusCode: 202 },
    ]);
  });

  it("resolves a vpc_ voice to the profile audioPath when scoped", async () => {
    gateway = await makeSpeechGateway();
    const project = gateway.repos.projects.create("xtts-clone");
    const key = createApiKey("tts+clone key", ["tts", "voice_clone"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });
    const profile = gateway.repos.voiceProfiles.create({
      projectId: project.id, name: "Me", audioPath: "/data/voice-profiles/vpc_x.wav",
      durationSeconds: 5, referenceText: null,
    });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/speech",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { model: "local/xtts", voice: profile.id, input: "hi" },
    });

    expect(res.statusCode).toBe(202);
    const stored = gateway.repos.jobs.find(res.json().id);
    expect(stored?.request).toMatchObject({ speaker_wav: "/data/voice-profiles/vpc_x.wav" });
  });

  it("rejects a vpc_ voice without voice_clone scope", async () => {
    gateway = await makeSpeechGateway();
    const project = gateway.repos.projects.create("xtts-noscope");
    const key = createApiKey("tts only", ["tts"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/speech",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { model: "local/xtts", voice: "vpc_whatever", input: "hi" },
    });

    expect(res.statusCode).toBe(403);
    expect(gateway.repos.usage.count()).toBe(0);
  });

  it("returns 404 for an unknown vpc_ profile", async () => {
    gateway = await makeSpeechGateway();
    const project = gateway.repos.projects.create("xtts-missing");
    const key = createApiKey("tts+clone", ["tts", "voice_clone"]);
    gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/speech",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { model: "local/xtts", voice: "vpc_missing", input: "hi" },
    });

    expect(res.statusCode).toBe(404);
  });

  it("returns 403 for a vpc_ profile owned by another project", async () => {
    gateway = await makeSpeechGateway();
    const owner = gateway.repos.projects.create("owner");
    const profile = gateway.repos.voiceProfiles.create({
      projectId: owner.id, name: "Owned", audioPath: "/x.wav", durationSeconds: 5, referenceText: null,
    });
    const other = gateway.repos.projects.create("other");
    const key = createApiKey("other key", ["tts", "voice_clone"]);
    gateway.repos.apiKeys.create({ projectId: other.id, ...key.record });

    const res = await gateway.inject({
      method: "POST",
      url: "/v1/audio/speech",
      headers: { authorization: `Bearer ${key.plaintext}` },
      payload: { model: "local/xtts", voice: profile.id, input: "hi" },
    });

    expect(res.statusCode).toBe(403);
  });

  describe("diarization", () => {
    it("sync transcription with diarize=true returns annotated segments", async () => {
      whisper = await makeFakeWhisperServer();
      gateway = await buildApp({
        logger: false,
        config: loadConfig({
          AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
          AI_LAB_DATABASE_PATH: ":memory:",
          WHISPER_BASE_URL: whisper.baseUrl,
        }),
      });
      const project = gateway.repos.projects.create("diarize-sync");
      const key = createApiKey("stt key", ["stt"]);
      gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

      const payload = multipartBody([
        { name: "diarize", value: "true" },
        { name: "file", filename: "voice.ogg", contentType: "audio/ogg", bytes: new Uint8Array([1, 2, 3]) },
      ]);

      const res = await gateway.inject({
        method: "POST",
        url: "/v1/audio/transcriptions",
        headers: { authorization: `Bearer ${key.plaintext}`, "content-type": payload.contentType },
        payload: payload.body,
      });

      expect(res.statusCode).toBe(200);
      const body = res.json<{ text: string; segments: Array<{ start: number; end: number; text: string; speaker: string | null }> }>();
      expect(body.text).toBe("recognized speech");
      expect(body.segments).toEqual([
        { start: 0.0, end: 2.5, text: "recognized speech", speaker: "SPEAKER_00" },
      ]);
      expect(whisper.diarizationRequests).toHaveLength(1);
    });

    it("sync transcription without diarize returns only text, no segments field", async () => {
      whisper = await makeFakeWhisperServer();
      gateway = await buildApp({
        logger: false,
        config: loadConfig({
          AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
          AI_LAB_DATABASE_PATH: ":memory:",
          WHISPER_BASE_URL: whisper.baseUrl,
        }),
      });
      const project = gateway.repos.projects.create("no-diarize");
      const key = createApiKey("stt key", ["stt"]);
      gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

      const payload = multipartBody([
        { name: "file", filename: "voice.ogg", contentType: "audio/ogg", bytes: new Uint8Array([1, 2, 3]) },
      ]);

      const res = await gateway.inject({
        method: "POST",
        url: "/v1/audio/transcriptions",
        headers: { authorization: `Bearer ${key.plaintext}`, "content-type": payload.contentType },
        payload: payload.body,
      });

      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ text: "recognized speech" });
      expect(whisper.diarizationRequests).toHaveLength(0);
    });

    it("async transcription stores diarize=true in job request", async () => {
      gateway = await buildApp({
        logger: false,
        config: loadConfig({
          AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-admin-key",
          AI_LAB_DATABASE_PATH: ":memory:",
        }),
      });
      const project = gateway.repos.projects.create("diarize-async");
      const key = createApiKey("stt key", ["stt"]);
      gateway.repos.apiKeys.create({ projectId: project.id, ...key.record });

      const payload = multipartBody([
        { name: "diarize", value: "true" },
        { name: "file", filename: "voice.ogg", contentType: "audio/ogg", bytes: new Uint8Array([1, 2, 3]) },
      ]);

      const res = await gateway.inject({
        method: "POST",
        url: "/v1/audio/transcriptions/async",
        headers: { authorization: `Bearer ${key.plaintext}`, "content-type": payload.contentType },
        payload: payload.body,
      });

      expect(res.statusCode).toBe(202);
      const job = gateway.repos.jobs.find(res.json<{ id: string }>().id);
      expect((job!.request as { diarize?: boolean }).diarize).toBe(true);
    });
  });
});

import { XttsClient, DEFAULT_XTTS_SETTINGS } from "../src/clients/xtts-client.js";

describe("XttsClient", () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it("synthesize() calls POST /tts_to_audio and returns bytes", async () => {
    const fakeBytes = Buffer.from("fake-audio-data");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      headers: { get: () => "audio/wav" },
      arrayBuffer: async () => fakeBytes.buffer,
    }));
    const client = new XttsClient("http://xtts:8082");
    const result = await client.synthesize({
      text: "Hello world",
      speakerWavPath: "/voice-profiles/vpc_test.wav",
      language: "ru",
    });
    expect(result.bytes.length).toBeGreaterThan(0);
    expect(result.contentType).toBe("audio/wav");
  });

  it("synthesize() throws ApiError when backend unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    const client = new XttsClient("http://xtts:8082");
    await expect(
      client.synthesize({ text: "hi", speakerWavPath: "/x.wav", language: "en" }),
    ).rejects.toThrow("XTTS backend is unavailable");
  });

  it("synthesize() throws ApiError on non-ok response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
    }));
    const client = new XttsClient("http://xtts:8082");
    await expect(
      client.synthesize({ text: "hi", speakerWavPath: "/x.wav", language: "en" }),
    ).rejects.toThrow("XTTS backend returned HTTP 500");
  });

  it("setSettings() POSTs the full settings object to /set_tts_settings", async () => {
    const fetchMock = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("fetch", fetchMock);
    const client = new XttsClient("http://xtts:8082");

    await client.setSettings({ ...DEFAULT_XTTS_SETTINGS, speed: 1.5 });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://xtts:8082/set_tts_settings");
    expect(init.method).toBe("POST");
    const sent = JSON.parse(init.body);
    expect(sent.speed).toBe(1.5);
    expect(sent.temperature).toBe(DEFAULT_XTTS_SETTINGS.temperature);
    expect(sent.repetition_penalty).toBe(DEFAULT_XTTS_SETTINGS.repetition_penalty);
  });

  it("setSettings() throws ApiError when backend unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    const client = new XttsClient("http://xtts:8082");
    await expect(client.setSettings(DEFAULT_XTTS_SETTINGS)).rejects.toThrow(
      "XTTS backend is unavailable",
    );
  });

  it("setSettings() throws ApiError on non-ok response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    const client = new XttsClient("http://xtts:8082");
    await expect(client.setSettings(DEFAULT_XTTS_SETTINGS)).rejects.toThrow(
      "XTTS backend returned HTTP 500",
    );
  });
});
