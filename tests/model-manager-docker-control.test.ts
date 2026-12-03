import { describe, it, expect } from "vitest"
import { pickRunning } from "../src/model-manager/docker-control.js"

const info = (name: string, id: string) => ({ Id: id, Names: [`/${name}`] })

describe("pickRunning", () => {
  it("strips docker's leading slash and keeps only the names we asked about", () => {
    const result = pickRunning(
      [info("ai-lab-speaches-1", "aaa"), info("some-other-container", "bbb")],
      ["ai-lab-speaches-1", "ai-lab-qwen-tts-1"],
    )
    expect([...result.keys()]).toEqual(["ai-lab-speaches-1"])
  })

  it("maps each name to its container id, for a later inspect", () => {
    expect(pickRunning([info("ai-lab-qwen-tts-1", "cid-123")], ["ai-lab-qwen-tts-1"]).get("ai-lab-qwen-tts-1"))
      .toBe("cid-123")
  })

  it("returns empty when nothing we care about is running", () => {
    expect(pickRunning([info("redis", "r1")], ["ai-lab-llama-1"]).size).toBe(0)
  })
})
