import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EvalJobExecutor,
  JobProcessor,
  type JobExecutor,
} from "../job-processor.ts";
import { RedisStream, type StreamWriter } from "../../shared/redis-stream.ts";
import type { JobUpdate } from "../../shared/jobs.ts";

function fixture(executor: JobExecutor = new EvalJobExecutor()) {
  const updates: JobUpdate[] = [];
  const processor = new JobProcessor(executor, {
    async publish(update) {
      updates.push(update);
      return "2-0";
    },
  });
  return { processor, updates };
}

for (const [source, expected] of [
  ["Promise.resolve(42)", "42"],
  ["'hello'", "hello"],
  ["false", "false"],
  ["({ answer: 42 })", '{"answer":42}'],
  ["[1, 2]", "[1,2]"],
  ["null", ""],
  ["undefined", ""],
]) {
  test(`executes and encodes ${source}`, async () => {
    const { processor, updates } = fixture();
    await processor.process("1-0", { id: "job", fn: source });
    assert.deepEqual(updates, [
      { streamEntryId: "1-0", jobId: "job", status: "processing", result: "" },
      { streamEntryId: "1-0", jobId: "job", status: "done", result: expected },
    ]);
  });
}

for (const source of [
  "throw new Error('broken')",
  "Promise.reject(new Error('broken'))",
  "1n",
]) {
  test(`execution or encoding failure reports failed: ${source}`, async () => {
    const { processor, updates } = fixture();
    await processor.process("1-0", { id: "job", fn: source });
    assert.deepEqual(
      updates.map(({ status }) => status),
      ["processing", "failed"],
    );
    assert.equal(updates[1].result, "");
  });
}

test("processing publication failure prevents execution", async () => {
  const processor = new JobProcessor(
    {
      async execute() {
        assert.fail("must not execute");
      },
    },
    {
      async publish() {
        throw new Error("delivery failed");
      },
    },
  );
  await assert.rejects(
    processor.process("1-0", { id: "job", fn: "42" }),
    /delivery failed/,
  );
});

test("final delivery failure stays pending and is not changed to a failed execution", async () => {
  const statuses: string[] = [];
  const processor = new JobProcessor(
    {
      async execute() {
        return 42;
      },
    },
    {
      async publish(update) {
        statuses.push(update.status);
        if (update.status === "done") throw new Error("delivery failed");
        return "2-0";
      },
    },
  );
  const writer: StreamWriter = {
    async xAdd() {
      return "2-0";
    },
    async xGroupCreate() {
      return "OK";
    },
    async xAck() {
      assert.fail("must not acknowledge");
    },
  };
  const stream = new RedisStream(writer, "jobs");
  await assert.rejects(
    stream.consumeOnce(
      {
        async xReadGroup() {
          return [
            {
              name: "jobs",
              messages: [{ id: "1-0", message: { id: "job", fn: "42" } }],
            },
          ];
        },
      },
      "group",
      "consumer",
      (entry) => processor.process(entry.id, entry.message),
    ),
    /delivery failed/,
  );
  assert.deepEqual(statuses, ["processing", "done"]);
});

test("successful status delivery precedes job acknowledgement", async () => {
  const events: string[] = [];
  const writer: StreamWriter = {
    async xAdd(_key, _id, message) {
      events.push(message.status);
      return "2-0";
    },
    async xGroupCreate() {
      return "OK";
    },
    async xAck() {
      events.push("ack");
      return 1;
    },
  };
  const stream = new RedisStream(writer, "jobs");
  const processor = new JobProcessor(
    new EvalJobExecutor(),
    new RedisStream(writer, "jobs_results"),
  );
  await stream.consumeOnce(
    {
      async xReadGroup() {
        return [
          {
            name: "jobs",
            messages: [{ id: "1-0", message: { id: "job", fn: "42" } }],
          },
        ];
      },
    },
    "group",
    "consumer",
    (entry) => processor.process(entry.id, entry.message),
  );
  assert.deepEqual(events, ["processing", "done", "ack"]);
});
