import { createHash, timingSafeEqual } from "node:crypto";
import { customAlphabet } from "nanoid";
import type { Scope } from "../db/repositories.js";

const tokenAlphabet = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ";
const keyId = customAlphabet(tokenAlphabet, 8);
const keySecret = customAlphabet(tokenAlphabet, 32);
const keyPattern = /^ailab_([0-9A-Za-z]{8})_.+$/;
const hashPattern = /^sha256:([a-f0-9]{64})$/;

export const validScopes = ["chat", "stt", "tts", "voice_clone", "admin"] as const satisfies readonly Scope[];

export interface ApiKeyLimits {
  rateLimitPerMinute?: number;
  concurrencyLimit?: number;
}

export interface StorableApiKeyRecord {
  name: string;
  prefix: string;
  keyHash: string;
  scopes: Scope[];
  rateLimitPerMinute: number;
  concurrencyLimit: number;
}

export interface CreatedApiKey {
  plaintext: string;
  record: StorableApiKeyRecord;
}

export function hashApiKey(plaintext: string): string {
  return `sha256:${createHash("sha256").update(plaintext, "utf8").digest("hex")}`;
}

export function apiKeyPrefix(plaintext: string): string {
  const match = keyPattern.exec(plaintext);
  if (!match) return "";
  return `ailab_${match[1]}`;
}

export function verifyApiKey(plaintext: string, expectedHash: string): boolean {
  const match = hashPattern.exec(expectedHash);
  if (!match) return false;

  const stored = Buffer.from(match[1], "hex");
  const candidate = Buffer.from(hashApiKey(plaintext).slice("sha256:".length), "hex");
  if (stored.length !== candidate.length) return false;

  return timingSafeEqual(stored, candidate);
}

export function createApiKey(name: string, scopes: Scope[], limits: ApiKeyLimits = {}): CreatedApiKey {
  const plaintext = `ailab_${keyId()}_${keySecret()}`;
  return {
    plaintext,
    record: {
      name,
      prefix: apiKeyPrefix(plaintext),
      keyHash: hashApiKey(plaintext),
      scopes,
      rateLimitPerMinute: limits.rateLimitPerMinute ?? 60,
      concurrencyLimit: limits.concurrencyLimit ?? 2,
    },
  };
}

export function parseScopes(input: string): Scope[] {
  const scopes = input
    .split(",")
    .map((scope) => scope.trim())
    .filter((scope) => scope.length > 0);

  if (scopes.length === 0) {
    throw new Error("At least one scope is required");
  }

  const invalid = scopes.filter((scope): scope is string => !validScopes.includes(scope as Scope));
  if (invalid.length > 0) {
    throw new Error(`Invalid scope(s): ${invalid.join(", ")}`);
  }

  return [...new Set(scopes)] as Scope[];
}
