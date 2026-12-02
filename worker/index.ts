import express from "express";
import os from "node:os";
import { createClient } from "redis";
import { JOBS_STREAM, RESULTS_STREAM } from "../shared/jobs.ts";
import { RedisStream } from "../shared/redis-stream.ts";
import { EvalJobExecutor, JobProcessor } from "./job-processor.ts";

async function main() {
  const redis = createClient({
    url: process.env.REDIS_URL || "redis://localhost:6379",
  });
  const reader = redis.duplicate();
  redis.on("error", (error) => console.error("Redis error", error));
  reader.on("error", (error) => console.error("Redis reader error", error));
  const jobStream = new RedisStream(redis, JOBS_STREAM);
  const resultStream = new RedisStream(redis, RESULTS_STREAM);
  const processor = new JobProcessor(new EvalJobExecutor(), resultStream);
  const group = "job_consumer";
  await Promise.all([redis.connect(), reader.connect()]);
  await jobStream.ensureGroup(group);
  const port = process.env.PORT || 3001;
  express().listen(port, () => console.log(`listening on port ${port}`));
  await jobStream.consume(
    reader,
    group,
    `${os.hostname()}-${process.pid}`,
    async (entry) => {
      await processor.process(entry.id, entry.message);
    },
  );
}

main().catch((error) => {
  console.error("Worker startup failed", error);
  process.exit(1);
});
