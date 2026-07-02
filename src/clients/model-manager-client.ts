export type Backend = "llama" | "xtts" | "fish" | "speaches";

export interface ModelManagerStatus {
  profile: "constrained_gpu" | "unified_memory";
  active_backends: Backend[];
  switching: boolean;
}

export class ModelManagerClient {
  constructor(private readonly baseUrl: string) {}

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
}
