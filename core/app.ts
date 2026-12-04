import express from "express";
import { InvalidJobError, type Jobs } from "./jobs.ts";

export function createApp(jobs: Jobs) {
  const app = express();
  app.use(express.json());
  app.post("/api/jobs", async (req, res) => {
    try {
      res.json({ job: await jobs.submit(req.body?.job) });
    } catch (error) {
      if (error instanceof InvalidJobError) {
        res.status(400).json({ message: error.message });
        return;
      }
      throw error;
    }
  });
  app.get("/api/jobs", async (_req, res) => {
    res.json({ jobs: await jobs.list() });
  });
  return app;
}
