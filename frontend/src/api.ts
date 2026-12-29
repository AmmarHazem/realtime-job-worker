import type { Job } from "../../shared/jobs";

export type { Job };

export async function listJobs(): Promise<Job[]> {
  const res = await fetch("/api/jobs");
  if (!res.ok) throw new Error(`Failed to load jobs (${res.status})`);
  const body = (await res.json()) as { jobs: Job[] };
  return body.jobs;
}

export async function submitJob(fn: string): Promise<Job> {
  const res = await fetch("/api/jobs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ job: { fn } }),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.message ?? `Failed to submit job (${res.status})`);
  }
  const body = (await res.json()) as { job: Job };
  return body.job;
}

export type WorkerState = { desired: number; ready: number };

// Keep in sync with the limits enforced by core (PATCH /api/k8s/worker-replicas).
export const MIN_WORKERS = 1;
export const MAX_WORKERS = 5;

async function failure(res: Response, fallback: string) {
  const body = await res.json().catch(() => null);
  return new Error(body?.message ?? `${fallback} (${res.status})`);
}

export async function getWorkerState(): Promise<WorkerState> {
  const res = await fetch("/api/k8s/worker-replicas");
  if (!res.ok) throw await failure(res, "Failed to load workers");
  return (await res.json()) as WorkerState;
}

export async function setWorkerReplicas(replicas: number): Promise<void> {
  const res = await fetch("/api/k8s/worker-replicas", {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ replicas }),
  });
  if (!res.ok) throw await failure(res, "Failed to scale workers");
}
