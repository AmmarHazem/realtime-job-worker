import assert from "node:assert/strict";
import { test } from "node:test";
import {
  JobsService,
  InvalidJobError,
  type JobRepository,
  type NewJob,
} from "../jobs.ts";
import type { Job, JobUpdate } from "../../shared/jobs.ts";

class MemoryJobs implements JobRepository {
  records: Job[] = [];
  async insert(job: NewJob): Promise<Job> {
    const record: Job = {
      id: job.id,
      fn: job.fn,
      status: "pending",
      submitted_at: job.submittedAt,
      result: null,
    };
    this.records.push(record);
    return record;
  }
  async list(): Promise<Job[]> {
    return this.records;
  }
  async applyUpdate(update: JobUpdate): Promise<void> {
    const job = this.records.find((job) => job.id === update.jobId);
    if (job && job.status !== "done" && job.status !== "failed") {
      job.status = update.status;
      job.result = update.result || null;
    }
  }
}

test("submission persists and queues the same identity without mutating input", async () => {
  const repository = new MemoryJobs();
  const messages: Record<string, string>[] = [];
  const jobs = new JobsService(repository, {
    async publish(message) {
      messages.push(message);
      return "1-0";
    },
  });
  const input = Object.freeze({ fn: "1 + 2", id: "client-id" });
  const job = await jobs.submit(input);
  assert.notEqual(job.id, input.id);
  assert.deepEqual(messages, [{ id: job.id, fn: input.fn }]);
  assert.deepEqual(await jobs.list(), [job]);
  assert.equal(job.status, "pending");
});

test("invalid submissions do not persist or publish", async () => {
  const repository = new MemoryJobs();
  const jobs = new JobsService(repository, {
    async publish() {
      assert.fail("must not publish");
    },
  });
  for (const input of [null, undefined, {}, { fn: 12 }, { fn: "  " }]) {
    await assert.rejects(jobs.submit(input), InvalidJobError);
  }
  assert.deepEqual(repository.records, []);
});

test("persistence failure prevents queue publication", async () => {
  const repository = new MemoryJobs();
  repository.insert = async () => {
    throw new Error("database unavailable");
  };
  const jobs = new JobsService(repository, {
    async publish() {
      assert.fail("must not publish");
    },
  });
  await assert.rejects(jobs.submit({ fn: "42" }), /database unavailable/);
});

test("queue and update persistence failures propagate to callers", async () => {
  const repository = new MemoryJobs();
  const jobs = new JobsService(repository, {
    async publish() {
      throw new Error("Redis unavailable");
    },
  });
  await assert.rejects(jobs.submit({ fn: "42" }), /Redis unavailable/);
  repository.applyUpdate = async () => {
    throw new Error("database unavailable");
  };
  await assert.rejects(
    jobs.applyUpdate({
      jobId: "job",
      streamEntryId: "1-0",
      status: "done",
      result: "42",
    }),
    /database unavailable/,
  );
});
