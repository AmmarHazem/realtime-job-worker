import express from "express";
import { JobsController } from "./jobs.controller.ts";
import { JobsService } from "./jobs.ts";
import { K8sAPIController } from "./k8s-api.controller.ts";
import { KubernetesWorkerScaler } from "./worker-scaler.ts";

export function createApp(jobs: JobsService) {
  const app = express();
  app.use(express.json());
  const jobsController = new JobsController({ jobs });
  const workerScaler = new KubernetesWorkerScaler();
  const k8sController = new K8sAPIController({ workerScaler });
  app.post("/api/jobs", jobsController.createJob.bind(jobsController));
  app.get("/api/jobs", jobsController.getJobs.bind(jobsController));
  app.get("/api/jobs-live", jobsController.getJobsLive.bind(jobsController));
  app.get(
    "/api/k8s/worker-replicas",
    k8sController.getWorkersState.bind(k8sController),
  );
  app.patch(
    "/api/k8s/worker-replicas",
    k8sController.scaleWorkers.bind(k8sController),
  );
  return app;
}
