import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { createClient } from "redis";
import { RESULTS_STREAM, type Job } from "../../shared/jobs.ts";

const coreUrl = process.env.TEST_CORE_URL;
const redisUrl = process.env.TEST_REDIS_URL;

test(
  "HTTP → Redis worker → PostgreSQL, including terminal update protection",
  { skip: !coreUrl || !redisUrl, timeout: 20000 },
  async () => {
    const redis = createClient({ url: redisUrl });
    redis.on("error", () => {});
    await redis.connect();
    try {
      async function list(): Promise<Job[]> {
        const response = await fetch(`${coreUrl}/api/jobs`);
        assert.equal(response.status, 200);
        return (await response.json()).jobs;
      }
      async function waitFor(id: string, status: string): Promise<Job> {
        for (let attempt = 0; attempt < 100; attempt++) {
          const job = (await list()).find((job) => job.id === id);
          if (job?.status === status) return job;
          await setTimeout(50);
        }
        throw new Error(`Timed out waiting for ${id} to become ${status}`);
      }
      for (const [fn, status, expected] of [
        ["Promise.resolve(42)", "done", "42"],
        ["({ answer: 42 })", "done", '{"answer":42}'],
        ["throw new Error('expected failure')", "failed", null],
      ]) {
        const response = await fetch(`${coreUrl}/api/jobs`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ job: { fn } }),
        });
        assert.equal(response.status, 200);
        const { job } = await response.json();
        const completed = await waitFor(job.id, status!);
        assert.equal(completed.result, expected);
        const updateId = await redis.xAdd(RESULTS_STREAM, "*", {
          jobId: job.id,
          streamEntryId: "late-update",
          status: "processing",
          result: "",
        });
        let acknowledged = false;
        for (let attempt = 0; attempt < 100; attempt++) {
          const groups = await redis.xInfoGroups(RESULTS_STREAM);
          const group = groups.find((group) => group.name === "job_producer");
          if (
            group &&
            group["last-delivered-id"] === updateId &&
            group.pending === 0
          ) {
            acknowledged = true;
            break;
          }
          await setTimeout(50);
        }
        assert.ok(
          acknowledged,
          "core must consume and acknowledge the late update",
        );
        const final = (await list()).find((record) => record.id === job.id)!;
        assert.equal(final.status, status);
        assert.equal(final.result, expected);
      }
      const invalid = await fetch(`${coreUrl}/api/jobs`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ job: {} }),
      });
      assert.equal(invalid.status, 400);
    } finally {
      await redis.quit();
    }
  },
);
