import { randomUUID } from "node:crypto";
import type { Job, JobUpdate } from "../shared/jobs.ts";

export type NewJob = { id: string; fn: string; submittedAt: string };
export interface JobRepository {
  insert(job: NewJob): Promise<Job>;
  list(): Promise<Job[]>;
  applyUpdate(update: JobUpdate): Promise<void>;
}

export interface JobQueue {
  publish(message: Record<string, string>): Promise<string>;
}

export class InvalidJobError extends Error {}

export class JobsService {
  private repository: JobRepository;
  private queue: JobQueue;

  constructor(repository: JobRepository, queue: JobQueue) {
    this.repository = repository;
    this.queue = queue;
  }

  async submit(input: unknown): Promise<Job> {
    if (
      !input ||
      typeof input !== "object" ||
      !("fn" in input) ||
      typeof input.fn !== "string" ||
      !input.fn.trim()
    ) {
      throw new InvalidJobError("invalid job");
    }
    const job = {
      id: randomUUID(),
      fn: input.fn,
      submittedAt: new Date().toISOString(),
    };
    const saved = await this.repository.insert(job);
    await this.queue.publish({ id: job.id, fn: job.fn });
    return saved;
  }

  list(): Promise<Job[]> {
    return this.repository.list();
  }

  applyUpdate(update: JobUpdate): Promise<void> {
    return this.repository.applyUpdate(update);
  }
}
