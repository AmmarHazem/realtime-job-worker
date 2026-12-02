import express from "express";
import os from "node:os";
import { Pool } from "pg";
import { createClient } from "redis";
import { randomUUID } from "node:crypto";

const app = express();

const port = process.env.PORT || 3000;
const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";

const redisClient = createClient({ url: redisUrl });

const pool = new Pool({
  user: process.env.DB_USER,
  host: process.env.DB_HOST,
  database: process.env.DB_NAME,
  password: process.env.DB_PASSWORD,
  port: Number(process.env.DB_PORT),
});

app.use(express.json());

type JobStatus = "pending" | "failed" | "done" | "processing";
type JobModel = {
  jobId: string;
  fn: string;
  submittedAt: string;
  status: JobStatus;
  result: any;
};

const REDIS_JOBS_STREAM_NAME = "jobs";
const REDIS_CONSUMER_GROUP_NAME = "job_producer";
const REDIS_RESULTS_STREAM_NAME = "jobs_results";
const REDIS_JOBS_HASH = "jobs_hash";
const CONSUMER_NAME = `${os.hostname()}-${process.pid}`;

app.post("/api/jobs", async (req, res) => {
  const job = req.body?.job;
  if (!job) {
    return res.status(400).json({ message: "invalid job" });
  }
  const jobId = randomUUID();
  const insertResult = await pool.query(
    "INSERT INTO jobs (id, fn, status, submitted_at) VALUES ($1, $2, $3, $4) RETURNING *",
    [jobId, job.fn, "pending", new Date().toISOString()],
  );
  if (!insertResult.rows.length) {
    res.status(500).json({ message: "error adding job" });
  }
  job.id = jobId;
  await redisClient.xAdd(REDIS_JOBS_STREAM_NAME, "*", job ?? {});
  res.json({ job: insertResult.rows[0] });
});

app.get("/api/jobs", async (req, res) => {
  const result = await pool.query(
    `SELECT id, fn, status, submitted_at, result FROM jobs ORDER BY submitted_at DESC`,
  );
  res.json({ jobs: result.rows });
});

async function ensureConsumerGroup({
  streamName,
  groupName,
}: {
  streamName: string;
  groupName: string;
}) {
  try {
    const createConsumerGroupOk = await redisClient.xGroupCreate(
      streamName,
      groupName,
      "$",
      {
        MKSTREAM: true,
      },
    );
    if (createConsumerGroupOk !== "OK") {
      throw new Error("failed to create redis consumer group");
    }
  } catch (e) {
    if (e instanceof Error && e.message?.includes("BUSYGROUP")) {
      console.log(`consumer group ${groupName} already exists`);
    } else {
      throw e;
    }
  }
}

async function processReceivedJobUpdate({
  jobId,
  job,
}: {
  jobId: string;
  job: JobModel;
}) {
  try {
    await pool.query(
      "UPDATE jobs SET status = $1, result = NULLIF($2, '') WHERE id = $3 AND status NOT IN ('done', 'failed')",
      [job.status, job.result, job.jobId],
    );
  } catch (e) {
    console.log("processReceivedJobUpdate error", e);
  } finally {
    await redisClient.xAck(
      REDIS_RESULTS_STREAM_NAME,
      REDIS_CONSUMER_GROUP_NAME,
      jobId,
    );
  }
}

async function listenToJobStatusChange() {
  try {
    const newClient = redisClient.duplicate();
    await newClient.connect();
    while (true) {
      const redisResponse = await newClient.xReadGroup(
        REDIS_CONSUMER_GROUP_NAME,
        CONSUMER_NAME,
        [{ key: REDIS_RESULTS_STREAM_NAME, id: ">" }],
        {
          COUNT: 1,
          BLOCK: 0,
        },
      );
      console.log("core results", redisResponse);
      if (!redisResponse?.length) continue;
      for (const stream of redisResponse) {
        for (const job of stream.messages) {
          console.log(`Core [${CONSUMER_NAME}] Received:`, typeof job, job);
          await processReceivedJobUpdate({ job: job.message, jobId: job.id });
        }
      }
    }
  } catch (e) {
    console.log("error listening to job results", e);
  }
}

async function main() {
  try {
    await redisClient.connect();
    await Promise.all([
      ensureConsumerGroup({
        streamName: REDIS_JOBS_STREAM_NAME,
        groupName: REDIS_CONSUMER_GROUP_NAME,
      }),
      ensureConsumerGroup({
        streamName: REDIS_RESULTS_STREAM_NAME,
        groupName: REDIS_CONSUMER_GROUP_NAME,
      }),
    ]);
    app.listen(port, async () => {
      console.log(`listening on port ${port}`);
      listenToJobStatusChange();
    });
  } catch (e) {
    console.log("main error", e);
  } finally {
    console.log("finally");
  }
}

main();
