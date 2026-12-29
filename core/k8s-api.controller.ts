import type { Request, Response } from "express";
import type { WorkerScaler } from "./worker-scaler.ts";

export class K8sAPIController {
  private workerScaler: WorkerScaler;

  constructor({ workerScaler }: { workerScaler: WorkerScaler }) {
    this.workerScaler = workerScaler;
  }

  async getWorkersState(req: Request, res: Response) {
    const state = await this.workerScaler.get();
    res.json(state);
  }

  async scaleWorkers(req: Request, res: Response) {
    const replicas = Number(req.body.replicas);
    if (!replicas || isNaN(replicas)) {
      return res.status(400).json({ message: "invalid replicas" });
    }
    if (replicas < 1 || replicas > 5) {
      return res.status(400).json({ message: "invalid replicas" });
    }
    await this.workerScaler.scale(Math.round(replicas));
    res.json({ success: true });
  }
}
