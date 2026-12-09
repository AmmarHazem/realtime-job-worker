import { InvalidJobError, JobsService } from "./jobs.ts";
import type { Request, Response } from "express";

export class JobsController {
  jobs: JobsService;

  constructor({ jobs }: { jobs: JobsService }) {
    this.jobs = jobs;
  }

  getJobsLive(req: Request, res: Response) {
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    const interval = setInterval(async () => {
      const jobs = await this.jobs.list();
      const data = JSON.stringify(jobs);
      console.log("json jobs", data);
      res.write(`data: ${data}\n\n`);
    }, 2000);
    req.on("close", () => {
      clearInterval(interval);
      res.end();
    });
  }

  async getJobs(req: Request, res: Response) {
    res.json({ jobs: await this.jobs.list() });
  }

  async createJob(req: Request, res: Response) {
    try {
      res.json({ job: await this.jobs.submit(req.body?.job) });
    } catch (error) {
      if (error instanceof InvalidJobError) {
        res.status(400).json({ message: error.message });
        return;
      }
      throw error;
    }
  }
}
