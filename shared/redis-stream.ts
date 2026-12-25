export type StreamEntry = { id: string; message: Record<string, string> };

// Depend only on the commands used, rather than the entire Redis client.
export interface StreamWriter {
  xAdd(
    key: string,
    id: string,
    message: Record<string, string>,
  ): Promise<string>;
  xAck(key: string, group: string, id: string): Promise<number>;
  xGroupCreate(
    key: string,
    group: string,
    id: string,
    options: { MKSTREAM: boolean },
  ): Promise<string>;
}
export interface StreamReader {
  xReadGroup(
    group: string,
    consumer: string,
    streams: { key: string; id: string }[],
    options: { COUNT: number; BLOCK: number },
  ): Promise<{ name: string; messages: StreamEntry[] }[] | null>;
}

export class RedisStream {
  private writer: StreamWriter;
  private name: string;

  constructor(writer: StreamWriter, name: string) {
    this.writer = writer;
    this.name = name;
  }

  publish(message: Record<string, string>): Promise<string> {
    return this.writer.xAdd(this.name, "*", message);
  }

  async ensureGroup(group: string): Promise<void> {
    try {
      const result = await this.writer.xGroupCreate(this.name, group, "$", {
        MKSTREAM: true,
      });
      if (result !== "OK")
        throw new Error("Failed to create Redis consumer group");
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith("BUSYGROUP ")))
        throw error;
    }
  }

  async consumeOnce(
    reader: StreamReader,
    group: string,
    consumer: string,
    handle: (entry: StreamEntry) => Promise<void>,
  ): Promise<void> {
    const streams = await reader.xReadGroup(
      group,
      consumer,
      [{ key: this.name, id: ">" }],
      { COUNT: 1, BLOCK: 5000 },
    );
    for (const stream of streams ?? []) {
      for (const entry of stream.messages) {
        await handle(entry);
        await this.writer.xAck(this.name, group, entry.id);
      }
    }
  }

  async consume({
    reader,
    group,
    consumer,
    handle,
    abortController,
  }: ConsumeParams) {
    while (!abortController.signal.aborted) {
      try {
        await this.consumeOnce(reader, group, consumer, handle);
      } catch (error) {
        console.error(`Error consuming ${this.name}`, error);
        // Failed entries remain pending. Avoid a tight loop during a Redis outage.
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }
}

export type ConsumeParams = {
  reader: StreamReader;
  group: string;
  consumer: string;
  handle: (entry: StreamEntry) => Promise<void>;
  abortController: AbortController;
};
