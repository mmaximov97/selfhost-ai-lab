import { afterEach, describe, expect, it, vi } from "vitest";
import { S1MiniClient } from "../src/clients/s1mini-client.js";

describe("S1MiniClient", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("clean() sends the system prompt and control line, returns the cleaned content", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        id: "chatcmpl_fake",
        object: "chat.completion",
        created: 1,
        model: "s1-mini",
        choices: [{ index: 0, message: { role: "assistant", content: "Ship it Friday." }, finish_reason: "stop" }],
      }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = new S1MiniClient("http://s1mini:8080");
    const result = await client.clean("ship it friday");

    expect(result).toBe("Ship it Friday.");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("http://s1mini:8080/v1/chat/completions");
    const sent = JSON.parse(init.body);
    expect(sent.temperature).toBe(0);
    expect(sent.max_tokens).toBe(512);
    expect(sent.messages[0].role).toBe("system");
    expect(sent.messages[1].content).toContain("ship it friday");
    expect(sent.messages[1].content).toMatch(/^\[Styling:/);
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it("clean() throws ApiError when the sidecar is unreachable", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("ECONNREFUSED")));
    const client = new S1MiniClient("http://s1mini:8080");
    await expect(client.clean("hello")).rejects.toThrow("s1-mini is unavailable");
  });

  it("clean() throws ApiError on a non-ok response", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 500 }));
    const client = new S1MiniClient("http://s1mini:8080");
    await expect(client.clean("hello")).rejects.toThrow("s1-mini returned HTTP 500");
  });

  it("clean() throws ApiError when the response has no message content", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: {} }] }),
    }));
    const client = new S1MiniClient("http://s1mini:8080");
    await expect(client.clean("hello")).rejects.toThrow("s1-mini response did not include text");
  });

  it("clean() throws ApiError when the response content is blank", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: "   " } }] }),
    }));
    const client = new S1MiniClient("http://s1mini:8080");
    await expect(client.clean("hello")).rejects.toThrow("s1-mini response did not include text");
  });
});
