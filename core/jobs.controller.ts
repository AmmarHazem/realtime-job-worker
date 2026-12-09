import { InvalidJobError, JobsService } from "./jobs.ts";
import type { Request, Response } from "express";

export class JobsController {
  jobs: JobsService;

  constructor({ jobs }: { jobs: JobsService }) {
    this.jobs = jobs;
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
