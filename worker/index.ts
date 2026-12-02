import express from "express";
import os from "node:os";
import { createClient } from "redis";

const app = express();

const port = process.env.PORT || 3001;
const redisUrl = process.env.REDIS_URL || "redis://localhost:6379";

const redisClient = createClient({ url: redisUrl });

app.use(express.json());

const REDIS_JOBS_STREAM_NAME = "jobs";
const REDIS_CONSUMER_GROUP_NAME = "job_consumer";
const REDIS_RESULTS_STREAM_NAME = "jobs_results";
const CONSUMER_NAME = `${os.hostname()}-${process.pid}`;

async function ensureJobsConsumerGroup() {
  try {
    const createConsumerGroupOk = await redisClient.xGroupCreate(
      REDIS_JOBS_STREAM_NAME,
      REDIS_CONSUMER_GROUP_NAME,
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
      console.log("consumer group already exists");
    } else {
      throw e;
    }
  }
}

async function reportJobStatus({
  streamEntryId,
  status,
  jobId,
  result,
}: {
  streamEntryId: string;
  jobId: string;
  result: never;
  status: "done" | "failed" | "processing";
}) {
  try {
    await redisClient.xAdd(REDIS_RESULTS_STREAM_NAME, "*", {
      streamEntryId,
      jobId,
      status,
      result: result ?? "",
    });
  } catch (e) {
    console.log("error reporting job", e);
  }
}

async function executeJob({
  jobFn,
  jobId,
  streamEntryId,
}: {
  jobFn: string;
  jobId: string;
  streamEntryId: string;
}) {
  let result = null;
  try {
    result = await eval(jobFn);
    await reportJobStatus({
      jobId,
      streamEntryId,
      result: result as never,
      status: "done",
    });
  } catch (e) {
    console.log(`failed to process job ${streamEntryId}: ${jobFn}`);
    result = null;
    await reportJobStatus({
      jobId,
      streamEntryId,
      result: result as never,
      status: "failed",
    });
  } finally {
    return result;
  }
}

async function startProcessingJobs() {
  while (true) {
    try {
      const redisResponse = await redisClient.xReadGroup(
        REDIS_CONSUMER_GROUP_NAME,
        CONSUMER_NAME,
        [{ key: REDIS_JOBS_STREAM_NAME, id: ">" }],
        {
          COUNT: 1,
          BLOCK: 0,
        },
      );
      if (!redisResponse?.length) continue;
      for (const stream of redisResponse) {
        for (const job of stream.messages) {
          console.log(`Worker [${CONSUMER_NAME}] Received:`, typeof job, job);
          await reportJobStatus({
            streamEntryId: job.id,
            jobId: job.message.id,
            status: "processing",
            result: "" as never,
          });
          await executeJob({
            jobFn: job.message.fn,
            jobId: job.message.id,
            streamEntryId: job.id,
          });
          await redisClient.xAck(
            REDIS_JOBS_STREAM_NAME,
            REDIS_CONSUMER_GROUP_NAME,
            job.id,
          );
        }
      }
    } catch (e) {
      console.log("startProcessingJobs error", e);
    }
  }
}

async function main() {
  try {
    await redisClient.connect();
    await ensureJobsConsumerGroup();
    app.listen(port, async () => {
      console.log(`listening on port ${port}`);
      startProcessingJobs();
    });
  } catch (e) {
    console.log("main error", e);
  } finally {
    console.log("--- finally");
  }
}

main();
