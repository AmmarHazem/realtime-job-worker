import type { JobUpdate } from "../shared/jobs.ts";

export interface JobExecutor {
  execute(source: string): Promise<unknown>;
}
export interface StatusReporter {
  publish(update: JobUpdate): Promise<string>;
}

// Preserves the existing execution contract; only trusted code may be submitted.
export class EvalJobExecutor implements JobExecutor {
  async execute(source: string): Promise<unknown> {
    return await eval(source);
  }
}

export class JobProcessor {
  private executor: JobExecutor;
  private reporter: StatusReporter;

  constructor(executor: JobExecutor, reporter: StatusReporter) {
    this.executor = executor;
    this.reporter = reporter;
  }

  async process(
    streamEntryId: string,
    message: Record<string, string>,
  ): Promise<void> {
    if (!message.id || !message.fn) throw new Error("Invalid queued job");
    const update: JobUpdate = {
      streamEntryId,
      jobId: message.id,
      status: "processing",
      result: "",
    };
    await this.reporter.publish(update);
    let status: "done" | "failed" = "done";
    let result = "";
    try {
      const value = await this.executor.execute(message.fn);
      // Redis and the database use text. Preserve strings, JSON-encode structured values.
      result =
        value == null
          ? ""
          : typeof value === "string"
            ? value
            : (JSON.stringify(value) ?? "");
    } catch (error) {
      console.error(`Failed to execute job ${message.id}`, error);
      status = "failed";
    }
    // Delivery failure propagates instead of becoming an execution failure.
    await this.reporter.publish({ ...update, status, result });
  }
}
