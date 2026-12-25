import os from "node:os";
import { Pool } from "pg";
import { createClient } from "redis";
import { JOBS_STREAM, RESULTS_STREAM, parseJobUpdate } from "../shared/jobs.ts";
import { RedisStream } from "../shared/redis-stream.ts";
import { createApp } from "./app.ts";
import { JobsService } from "./jobs.ts";
import { PostgresJobs } from "./postgres-jobs.ts";

async function main() {
  const redis = createClient({
    url: process.env.REDIS_URL || "redis://localhost:6379",
  });
  const reader = redis.duplicate();
  redis.on("error", (error) => console.error("Redis error", error));
  reader.on("error", (error) => console.error("Redis reader error", error));
  const database = new Pool({
    user: process.env.DB_USER,
    host: process.env.DB_HOST,
    database: process.env.DB_NAME,
    password: process.env.DB_PASSWORD,
    port: Number(process.env.DB_PORT || 5432),
  });
  const jobStream = new RedisStream(redis, JOBS_STREAM);
  const resultStream = new RedisStream(redis, RESULTS_STREAM);
  const jobs = new JobsService(new PostgresJobs(database), jobStream);
  const group = "job_producer";
  await Promise.all([redis.connect(), reader.connect()]);
  await resultStream.ensureGroup(group);
  const port = process.env.PORT || 3000;
  createApp(jobs).listen(port, () => console.log(`listening on port ${port}`));
  await resultStream.consume({
    reader,
    group,
    consumer: `${os.hostname()}-${process.pid}`,
    handle: async (entry) => {
      await jobs.applyUpdate(parseJobUpdate(entry.message));
    },
    abortController: new AbortController(),
  });
}

main().catch((error) => {
  console.error("Core startup failed", error);
  process.exit(1);
});
