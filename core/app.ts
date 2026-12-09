import express from "express";
import { JobsController } from "./jobs.controller.ts";
import { JobsService } from "./jobs.ts";

export function createApp(jobs: JobsService) {
  const app = express();
  app.use(express.json());
  const jobsController = new JobsController({ jobs });
  app.post("/api/jobs", jobsController.createJob.bind(jobsController));
  app.get("/api/jobs", jobsController.getJobs.bind(jobsController));
  app.get("/api/jobs-live", jobsController.getJobsLive.bind(jobsController));
  return app;
}
