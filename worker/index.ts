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
  const server = express().listen(port, () =>
    console.log(`listening on port ${port}`),
  );
  const abortController = new AbortController();
  function gracefulShutdown(signal: "SIGTERM" | "SIGINT") {
    console.log("gracefulShutdown", signal);
    abortController.abort();
  }
  process.once("SIGTERM", () => gracefulShutdown("SIGTERM"));
  process.once("SIGINT", () => gracefulShutdown("SIGINT"));
  await jobStream.consume({
    reader,
    group,
    abortController,
    consumer: `${os.hostname()}-${process.pid}`,
    handle: async (entry) => {
      await processor.process(entry.id, entry.message);
    },
  });
  console.log("worker abort signal", abortController.signal);
  server.close();
  await Promise.all([redis.quit(), reader.quit()]);
  process.exit(0);
}

main().catch((error) => {
  console.error("Worker startup failed", error);
  process.exit(1);
});
