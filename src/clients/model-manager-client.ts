import { ApiError } from "../errors.js";

const DEFAULT_LEASE_TTL_MS = 120_000;

export type Backend = "llama" | "fish" | "speaches" | "qwen";

export type Workload = "chat" | "transcribe" | "diarize" | "tts" | "speech";

export interface ModelManagerStatus {
  profile: "constrained_gpu" | "unified_memory";
  active_backends: Backend[];
  switching: boolean;
}

export interface LeaseHandle {
  leaseId: string;
  expiresAt: number;
  /** The sidecar had to start or restart the backend container to grant this lease. */
  restarted: boolean;
}

/** One `withLease` invocation, split into waiting for the GPU and doing the work.
 *
 * Recorded so the digest can answer two questions that the logs cannot: how much
 * time the box loses to backend restarts, and whether a slow job was slow because
 * of the model or because of the wait. */
export interface LeaseEvent {
  backend: Backend;
  workload: Workload;
  restarted: boolean;
  acquireMs: number;
  workMs: number;
  ok: boolean;
  jobId: string | null;
}

export interface ModelManagerClientOptions {
  /** Left undefined outside the gateway and worker: the client stays a pure HTTP
   *  client, and the database write is wired where the repositories live. */
  recorder?: (event: LeaseEvent) => void;
}

export class ModelManagerClient {
  constructor(
    private readonly baseUrl: string,
    private readonly options: ModelManagerClientOptions = {},
  ) {}

  async status(): Promise<ModelManagerStatus> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/status`);
    } catch {
      throw new Error("Model Manager is unavailable");
    }
    if (!res.ok) {
      throw new Error(`Model Manager status failed: ${res.status}`);
    }
    return (await res.json()) as ModelManagerStatus;
  }

  async activate(backend: Backend): Promise<void> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/activate`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ backend }),
      });
    } catch {
      throw new Error("Model Manager is unavailable");
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string };
      throw new Error(body.error ?? `Model Manager activate failed: ${res.status}`);
    }
  }

  // Force-restart a backend's container to reclaim VRAM. speaches' DELETE /v1/models
  // unloads the model from its registry but the CUDA allocator keeps the memory, so a
  // fresh process is the only way to free the GPU for a subsequent pass (e.g. diarization).
  async restart(backend: Backend): Promise<void> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/restart`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ backend }),
      });
    } catch {
      throw new Error("Model Manager is unavailable");
    }
    if (!res.ok) {
      const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` })) as { error?: string };
      throw new Error(body.error ?? `Model Manager restart failed: ${res.status}`);
    }
  }

  async lease(backend: Backend, workload: Workload, ttlMs?: number): Promise<LeaseHandle> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/lease`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ backend, workload, ttl_ms: ttlMs }),
      });
    } catch {
      // Sidecar unreachable — transient; let the worker's 503 path retry rather than
      // permanently fail the job and delete its upload.
      throw new ApiError("Model Manager is unavailable", 503, "backend_unavailable");
    }
    const body = (await res.json().catch(() => ({}))) as {
      lease_id?: string; expires_at?: number; restarted?: boolean; error?: string;
    };
    if (!res.ok) {
      throw new ApiError(
        body.error ?? `Model Manager returned ${res.status}`,
        res.status,
        res.status === 503 ? "backend_unavailable" : "internal_error",
      );
    }
    return { leaseId: body.lease_id!, expiresAt: body.expires_at!, restarted: body.restarted === true };
  }

  async renewLease(leaseId: string, ttlMs?: number): Promise<void> {
    let res: Response;
    try {
      res = await fetch(`${this.baseUrl}/lease/${leaseId}/renew`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ttl_ms: ttlMs }),
      });
    } catch {
      throw new ApiError("Model Manager is unavailable", 503, "backend_unavailable");
    }
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new ApiError(body.error ?? `Model Manager returned ${res.status}`, res.status,
        res.status === 503 ? "backend_unavailable" : "internal_error");
    }
  }

  async releaseLease(leaseId: string): Promise<void> {
    try {
      await fetch(`${this.baseUrl}/lease/${leaseId}`, { method: "DELETE" });
    } catch {
      // Best effort: the lease's TTL is the backstop.
    }
  }

  /**
   * Acquire a lease, run fn, always release. Renews on a heartbeat so a job longer
   * than the lease TTL is not swept mid-run — the whole point of holding the lease.
   * The only sanctioned way to use a backend.
   */
  async withLease<T>(
    backend: Backend,
    workload: Workload,
    fn: () => Promise<T>,
    ttlMs: number = DEFAULT_LEASE_TTL_MS,
    jobId: string | null = null,
  ): Promise<T> {
    const acquireStart = Date.now();
    const { leaseId, restarted } = await this.lease(backend, workload, ttlMs);
    const acquireMs = Date.now() - acquireStart;
    const workStart = Date.now();
    let ok = false;
    const heartbeat = setInterval(() => {
      // Best-effort: if renew fails (e.g. the lease already lapsed), there is nothing to
      // do — the release/finally still runs. Do not let it reject the job.
      void this.renewLease(leaseId, ttlMs).catch(() => {});
    }, Math.max(1, Math.floor(ttlMs / 2)));
    if (typeof heartbeat.unref === "function") heartbeat.unref();
    try {
      const result = await fn();
      ok = true;
      return result;
    } finally {
      const workMs = Date.now() - workStart;
      clearInterval(heartbeat);
      // Recorded before the release so a failing release cannot swallow the measurement,
      // and never allowed to throw: losing a statistics row must not lose the job.
      try {
        this.options.recorder?.({ backend, workload, restarted, acquireMs, workMs, ok, jobId });
      } catch {
        // Intentionally ignored — see above.
      }
      await this.releaseLease(leaseId);
    }
  }
}
