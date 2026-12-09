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
