import assert from "node:assert/strict";
import { test } from "node:test";
import {
  RedisStream,
  type StreamWriter,
  type StreamReader,
} from "../../shared/redis-stream.ts";
import { parseJobUpdate } from "../../shared/jobs.ts";

function fixture() {
  const events: string[] = [];
  const writer: StreamWriter = {
    async xAdd() {
      return "1-0";
    },
    async xAck(key, group, id) {
      events.push(`ack:${key}:${group}:${id}`);
      return 1;
    },
    async xGroupCreate() {
      return "OK";
    },
  };
  const reader: StreamReader = {
    async xReadGroup() {
      return [
        {
          name: "jobs_results",
          messages: [
            {
              id: "1-0",
              message: {
                jobId: "job",
                streamEntryId: "2-0",
                status: "done",
                result: "42",
              },
            },
          ],
        },
      ];
    },
  };
  return {
    events,
    writer,
    reader,
    stream: new RedisStream(writer, "jobs_results"),
  };
}

test("acknowledges only after the handler completes", async () => {
  const { stream, reader, events } = fixture();
  await stream.consumeOnce(reader, "group", "consumer", async (entry) => {
    assert.equal(parseJobUpdate(entry.message).result, "42");
    events.push("persist");
  });
  assert.deepEqual(events, ["persist", "ack:jobs_results:group:1-0"]);
});

test("failed persistence or malformed updates remain unacknowledged", async () => {
  const { stream, reader, events } = fixture();
  await assert.rejects(
    stream.consumeOnce(reader, "group", "consumer", async () => {
      throw new Error("database failed");
    }),
    /database failed/,
  );
  assert.deepEqual(events, []);
  assert.throws(
    () => parseJobUpdate({ jobId: "job", status: "invalid" }),
    /Invalid job update/,
  );
});

test("empty reads and acknowledgement failures are handled without false success", async () => {
  const { stream, reader, writer, events } = fixture();
  await stream.consumeOnce(
    {
      async xReadGroup() {
        return null;
      },
    },
    "group",
    "consumer",
    async () => assert.fail(),
  );
  assert.deepEqual(events, []);
  writer.xAck = async () => {
    throw new Error("ack failed");
  };
  await assert.rejects(
    stream.consumeOnce(reader, "group", "consumer", async () => {}),
    /ack failed/,
  );
});

test("group setup tolerates only Redis BUSYGROUP errors", async () => {
  const { stream, writer } = fixture();
  await stream.ensureGroup("group");
  writer.xGroupCreate = async () => {
    throw new Error("BUSYGROUP Consumer Group name already exists");
  };
  await stream.ensureGroup("group");
  writer.xGroupCreate = async () => {
    throw new Error("connection refused");
  };
  await assert.rejects(stream.ensureGroup("group"), /connection refused/);
});
