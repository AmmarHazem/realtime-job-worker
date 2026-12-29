import { readFileSync } from "node:fs";

export interface WorkerScaler {
  get(): Promise<{ desired: number; ready: number }>;
  scale(replicas: number): Promise<void>;
}

export class KubernetesWorkerScaler implements WorkerScaler {
  private base: string;
  private url: string;

  constructor() {
    if (
      !process.env.KUBERNETES_SERVICE_HOST ||
      !process.env.KUBERNETES_SERVICE_PORT
    ) {
      console.log("no k8s service host or port");
    }
    this.base = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`;
    this.url = `${this.base}/apis/apps/v1/namespaces/job-worker/deployments/worker`;
  }

  private getToken() {
    const token = readFileSync(
      "/var/run/secrets/kubernetes.io/serviceaccount/token",
      "utf8",
    );
    console.log("k8s service account token", token);
    return token;
  }

  async get(): Promise<{ desired: number; ready: number }> {
    const res = await fetch(this.url, {
      headers: { Authorization: `Bearer ${this.getToken()}` },
    });
    if (!res.ok) throw new Error(`Kubernetes API ${res.status}`);
    const d = await res.json();
    return { desired: d.spec.replicas, ready: d.status.readyReplicas ?? 0 };
  }

  async scale(replicas: number): Promise<void> {
    const res = await fetch(`${this.url}/scale`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${this.getToken()}`,
        "Content-Type": "application/merge-patch+json",
      },
      body: JSON.stringify({ spec: { replicas } }),
    });
    if (!res.ok) throw new Error(`Kubernetes API ${res.status}`);
  }
}
