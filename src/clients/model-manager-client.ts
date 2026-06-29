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
}
