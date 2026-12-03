import { describe, it, expect, afterEach } from "vitest";
import { createDatabase } from "../src/db/database.js";
import { createRepositories } from "../src/db/repositories.js";
import { createApiKey } from "../src/auth/api-keys.js";
import { makeTestApp } from "./helpers/test-app.js";

function makeRepos() {
  const db = createDatabase(":memory:")
  return { repos: createRepositories(db), db }
}

describe("voiceProfiles repository", () => {
  it("creates and finds a voice profile", () => {
    const { repos } = makeRepos()
    const project = repos.projects.create("test-project")
    const profile = repos.voiceProfiles.create({
      projectId: project.id,
      name: "My Voice",
      audioPath: "/data/voice-profiles/vpc_test.wav",
      durationSeconds: 5.2,
      referenceText: null,
    })
    expect(profile.id).toMatch(/^vpc_/)
    expect(profile.name).toBe("My Voice")
    expect(profile.audioPath).toBe("/data/voice-profiles/vpc_test.wav")
    expect(profile.durationSeconds).toBe(5.2)

    const found = repos.voiceProfiles.find(profile.id)
    expect(found?.id).toBe(profile.id)
  })

  it("lists profiles by project", () => {
    const { repos } = makeRepos()
    const prjA = repos.projects.create("project-a")
    const prjB = repos.projects.create("project-b")
    repos.voiceProfiles.create({ projectId: prjA.id, name: "A", audioPath: "/a.wav", durationSeconds: 3, referenceText: null })
    repos.voiceProfiles.create({ projectId: prjA.id, name: "B", audioPath: "/b.wav", durationSeconds: 4, referenceText: null })
    repos.voiceProfiles.create({ projectId: prjB.id, name: "C", audioPath: "/c.wav", durationSeconds: 5, referenceText: null })

    const list = repos.voiceProfiles.listByProject(prjA.id)
    expect(list).toHaveLength(2)
    expect(list.map(p => p.name)).toEqual(["A", "B"])
  })

  it("deletes a voice profile", () => {
    const { repos } = makeRepos()
    const project = repos.projects.create("test-delete")
    const profile = repos.voiceProfiles.create({
      projectId: project.id, name: "X", audioPath: "/x.wav", durationSeconds: 3, referenceText: null,
    })
    repos.voiceProfiles.remove(profile.id)
    expect(repos.voiceProfiles.find(profile.id)).toBeNull()
  })

  it("returns null for non-existent profile", () => {
    const { repos } = makeRepos()
    expect(repos.voiceProfiles.find("vpc_missing")).toBeNull()
  })
})

function multipartBody(parts: Array<
  { name: string; value: string } |
  { name: string; filename: string; contentType: string; bytes: Uint8Array }
>) {
  const boundary = "----voice-test-boundary"
  const chunks: Buffer[] = []
  for (const part of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\n`))
    if ("filename" in part) {
      chunks.push(Buffer.from(
        `Content-Disposition: form-data; name="${part.name}"; filename="${part.filename}"\r\nContent-Type: ${part.contentType}\r\n\r\n`
      ))
      chunks.push(Buffer.from(part.bytes))
      chunks.push(Buffer.from("\r\n"))
    } else {
      chunks.push(Buffer.from(`Content-Disposition: form-data; name="${part.name}"\r\n\r\n${part.value}\r\n`))
    }
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`))
  return { body: Buffer.concat(chunks), contentType: `multipart/form-data; boundary=${boundary}` }
}

// 16kHz mono 16-bit PCM silence: 5 seconds = 160,000 samples * 2 bytes = 320,000 bytes
const FIVE_SECOND_PCM = Buffer.alloc(16000 * 2 * 5)

describe("voice profile routes availability", () => {
  let app: Awaited<ReturnType<typeof makeTestApp>> | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  it("404s on /v1/voice-profiles when VOICE_CLONE_ENABLED is not set", async () => {
    app = await makeTestApp()
    const project = app.repos.projects.create("voice-disabled")
    const key = createApiKey("voice key", ["voice_clone"])
    app.repos.apiKeys.create({ projectId: project.id, ...key.record })

    const res = await app.inject({
      method: "POST",
      url: "/v1/voice-profiles",
      headers: { authorization: `Bearer ${key.plaintext}` },
    })

    expect(res.statusCode).toBe(404)
  })

  it("serves /v1/voice-profiles when VOICE_CLONE_ENABLED=true", async () => {
    app = await makeTestApp({ voiceCloneEnabled: true })
    const project = app.repos.projects.create("voice-enabled")
    const key = createApiKey("voice key", ["voice_clone"])
    app.repos.apiKeys.create({ projectId: project.id, ...key.record })

    const res = await app.inject({
      method: "GET",
      url: "/v1/voice-profiles",
      headers: { authorization: `Bearer ${key.plaintext}` },
    })

    expect(res.statusCode).toBe(200)
  })
})

describe("voice profile routes", () => {
  let app: Awaited<ReturnType<typeof makeTestApp>> | undefined

  afterEach(async () => {
    await app?.close()
    app = undefined
  })

  async function makeVoiceApp() {
    app = await makeTestApp({ voiceCloneEnabled: true })
    const project = app.repos.projects.create("voice-test-project")
    const key = createApiKey("voice key", ["voice_clone"])
    app.repos.apiKeys.create({ projectId: project.id, ...key.record })
    return { app, project, plaintext: key.plaintext }
  }

  it("GET /v1/voice-profiles returns empty list for new project", async () => {
    const { app, plaintext } = await makeVoiceApp()
    const res = await app.inject({
      method: "GET",
      url: "/v1/voice-profiles",
      headers: { authorization: `Bearer ${plaintext}` },
    })
    expect(res.statusCode).toBe(200)
    expect(res.json()).toMatchObject({ object: "list", data: [] })
  })

  it("GET /v1/voice-profiles returns 401 without auth", async () => {
    const { app } = await makeVoiceApp()
    const res = await app.inject({ method: "GET", url: "/v1/voice-profiles" })
    expect(res.statusCode).toBe(401)
  })

  it("DELETE /v1/voice-profiles/:id returns 404 for missing profile", async () => {
    const { app, plaintext } = await makeVoiceApp()
    const res = await app.inject({
      method: "DELETE",
      url: "/v1/voice-profiles/vpc_doesnotexist",
      headers: { authorization: `Bearer ${plaintext}` },
    })
    expect(res.statusCode).toBe(404)
  })

  it("POST /v1/voice-profiles returns 400 when name is missing", async () => {
    const { app, plaintext } = await makeVoiceApp()
    const { body, contentType } = multipartBody([
      { name: "audio", filename: "sample.wav", contentType: "audio/wav", bytes: FIVE_SECOND_PCM },
    ])
    const res = await app.inject({
      method: "POST",
      url: "/v1/voice-profiles",
      headers: { authorization: `Bearer ${plaintext}`, "content-type": contentType },
      body,
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: { message: "name is required" } })
  })

  it("POST /v1/voice-profiles returns 400 when audio is missing", async () => {
    const { app, plaintext } = await makeVoiceApp()
    const { body, contentType } = multipartBody([
      { name: "name", value: "My Voice" },
    ])
    const res = await app.inject({
      method: "POST",
      url: "/v1/voice-profiles",
      headers: { authorization: `Bearer ${plaintext}`, "content-type": contentType },
      body,
    })
    expect(res.statusCode).toBe(400)
    expect(res.json()).toMatchObject({ error: { message: "audio file is required" } })
  })

  it("POST /v1/voice-profiles creates a profile and returns 201", async () => {
    const { app, plaintext } = await makeVoiceApp()
    const { body, contentType } = multipartBody([
      { name: "name", value: "Test Voice" },
      { name: "audio", filename: "sample.wav", contentType: "audio/wav", bytes: FIVE_SECOND_PCM },
    ])
    const res = await app.inject({
      method: "POST",
      url: "/v1/voice-profiles",
      headers: { authorization: `Bearer ${plaintext}`, "content-type": contentType },
      body,
    })
    expect(res.statusCode).toBe(201)
    const json = res.json()
    expect(json).toMatchObject({ name: "Test Voice" })
    expect(json.id).toMatch(/^vpc_/)
    expect(json.duration_seconds).toBeGreaterThan(0)
  })
})
