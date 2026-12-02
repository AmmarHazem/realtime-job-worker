import type { Pool } from "pg";
import type { Job, JobUpdate } from "../shared/jobs.ts";
import type { JobRepository, NewJob } from "./jobs.ts";

export class PostgresJobs implements JobRepository {
  private database: Pick<Pool, "query">;

  constructor(database: Pick<Pool, "query">) {
    this.database = database;
  }

  async insert(job: NewJob): Promise<Job> {
    const result = await this.database.query<Job>(
      "INSERT INTO jobs (id, fn, status, submitted_at) VALUES ($1, $2, $3, $4) RETURNING *",
      [job.id, job.fn, "pending", job.submittedAt],
    );
    if (!result.rows[0]) throw new Error("error adding job");
    return result.rows[0];
  }

  async list(): Promise<Job[]> {
    const result = await this.database.query<Job>(
      "SELECT id, fn, status, submitted_at, result FROM jobs ORDER BY submitted_at DESC",
    );
    return result.rows;
  }

  async applyUpdate(update: JobUpdate): Promise<void> {
    await this.database.query(
      "UPDATE jobs SET status = $1, result = NULLIF($2, '') WHERE id = $3 AND status NOT IN ('done', 'failed')",
      [update.status, update.result, update.jobId],
    );
  }
}
