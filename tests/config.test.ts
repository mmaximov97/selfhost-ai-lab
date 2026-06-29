import { describe, expect, it } from "vitest";
import { loadConfig, parseConfig } from "../src/config.js";

describe("loadConfig", () => {
  it("loads defaults for local development", () => {
    const cfg = loadConfig({
      AI_LAB_ADMIN_BOOTSTRAP_KEY: "dev-admin",
    });

    expect(cfg.host).toBe("0.0.0.0");
    expect(cfg.port).toBe(8080);
    expect(cfg.databasePath).toBe("data/ai-lab.db");
    expect(cfg.redisUrl).toBe("redis://localhost:6379");
    expect(cfg.llamaBaseUrl).toBe("http://localhost:8081");
    expect(cfg.whisperBaseUrl).toBe("http://localhost:8082");
    expect(cfg.piperBaseUrl).toBe("http://localhost:8083");
    expect(cfg.voiceCloneEnabled).toBe(false);
    expect(cfg.debugLogPrompts).toBe(false);
    expect(cfg.adminBootstrapKey).toBe("dev-admin");
  });

  it("rejects missing admin bootstrap key", () => {
    expect(() => loadConfig({})).toThrow(/AI_LAB_ADMIN_BOOTSTRAP_KEY/);
  });

  it("coerces numbers and booleans from env strings", () => {
    const cfg = loadConfig({
      AI_LAB_ADMIN_BOOTSTRAP_KEY: "dev-admin",
      AI_LAB_PORT: "9090",
      VOICE_CLONE_ENABLED: "true",
      DEBUG_LOG_PROMPTS: "true",
    });

    expect(cfg.port).toBe(9090);
    expect(cfg.voiceCloneEnabled).toBe(true);
    expect(cfg.debugLogPrompts).toBe(true);
  });

  it("rejects malformed backend URLs", () => {
    expect(() =>
      loadConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "dev-admin",
        LLAMA_BASE_URL: "not-a-url",
      }),
    ).toThrow(/LLAMA_BASE_URL/);
  });
});

describe("config", () => {
  it("parses new model orchestration env vars with defaults", () => {
    const config = parseConfig({
      AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-key-1234",
    });
    expect(config.modelManagerUrl).toBe("http://model-manager:8090");
    expect(config.xttsBaseUrl).toBe("http://xtts:8082");
    expect(config.modelManagerProfile).toBe("constrained_gpu");
    expect(config.llamaNgl).toBe(33);
    expect(config.voiceProfilesDir).toBe("data/voice-profiles");
  });

  it("accepts constrained_gpu and unified_memory profiles", () => {
    const a = parseConfig({
      AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-key-1234",
      MODEL_MANAGER_PROFILE: "constrained_gpu",
    });
    expect(a.modelManagerProfile).toBe("constrained_gpu");

    const b = parseConfig({
      AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-key-1234",
      MODEL_MANAGER_PROFILE: "unified_memory",
    });
    expect(b.modelManagerProfile).toBe("unified_memory");
  });

  it("rejects unknown profile values", () => {
    expect(() =>
      parseConfig({
        AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-key-1234",
        MODEL_MANAGER_PROFILE: "turbo_mode",
      })
    ).toThrow();
  });

  it("parses LLAMA_NGL as integer", () => {
    const config = parseConfig({
      AI_LAB_ADMIN_BOOTSTRAP_KEY: "test-key-1234",
      LLAMA_NGL: "20",
    });
    expect(config.llamaNgl).toBe(20);
  });
});
