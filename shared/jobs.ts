export const JOBS_STREAM = "jobs";
export const RESULTS_STREAM = "jobs_results";
export type JobStatus = "pending" | "processing" | "done" | "failed";
export type JobUpdate = {
  jobId: string;
  streamEntryId: string;
  status: Exclude<JobStatus, "pending">;
  result: string;
};
export type Job = {
  id: string;
  fn: string;
  status: JobStatus;
  submitted_at: string | Date;
  result: string | null;
};

export function parseJobUpdate(message: Record<string, string>): JobUpdate {
  const { jobId, streamEntryId, status, result } = message;
  if (
    !jobId ||
    !streamEntryId ||
    (status !== "processing" && status !== "done" && status !== "failed") ||
    typeof result !== "string"
  ) {
    throw new Error("Invalid job update");
  }
  return { jobId, streamEntryId, status, result };
}
