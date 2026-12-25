# Scaling workers from the frontend

Design notes for letting users choose the number of worker replicas from the web app. The browser cannot talk to Kubernetes directly, so `core` changes the `worker` Deployment's replica count on its behalf.

The work is split into three parts, in the order they should be implemented:

1. Graceful shutdown in the worker (makes scale-down safe).
2. RBAC (lets `core` scale only the worker Deployment).
3. Endpoints in `core` (the API the frontend calls).

The snippets below are illustrations. None of them has been applied to the code.

---

## Part 1: Graceful shutdown in the worker

### The problem

When Kubernetes scales a Deployment down, it picks a pod and runs this sequence:

1. The pod is marked `Terminating` and removed from Service endpoints.
2. The container gets **SIGTERM**.
3. Kubernetes waits `terminationGracePeriodSeconds` (default 30s).
4. Then it sends **SIGKILL**, which cannot be caught.

The worker handles none of this. If it is in the middle of `eval(job)` when SIGTERM arrives, the process dies. The stream entry was delivered to this consumer but never acked, so it stays in the group's pending list under a consumer name that will never come back. Nothing reclaims it, so the job stays `processing` forever. Without graceful shutdown, scale-down loses jobs.

There is a second obstacle. `consumeOnce` calls `xReadGroup` with `BLOCK: 0`, which means wait forever. If the loop is parked in that read, it cannot notice a shutdown request.

### The approach

1. On SIGTERM, set a "stop" flag and do not start new work.
2. Make the read block for a **finite time**, so the loop re-checks the flag regularly.
3. Let an in-flight job finish and ack, then close connections and exit with code 0.

### What changes (sketch)

In `shared/redis-stream.ts`, the loop takes an `AbortSignal` and the read uses a timeout:

```ts
{ COUNT: 1, BLOCK: 5000 }          // was BLOCK: 0

async consume(reader, group, consumer, handle, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      await this.consumeOnce(reader, group, consumer, handle);
    } catch (error) { /* unchanged */ }
  }
}
```

`consumeOnce` already handles every entry fully (handle, then `xAck`) before returning. That gives the key guarantee: **once the loop reads an entry, it finishes and acks it before it looks at the flag again.** Shutdown can only happen between jobs.

In `worker/index.ts`, wire the signal:

```ts
const shutdown = new AbortController();
for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.once(sig, () => {
    console.log(`${sig} received, finishing current job`);
    shutdown.abort();
  });
}

const server = express().listen(port, ...);
await jobStream.consume(reader, group, consumerName, handler, shutdown.signal);

// reached only after the loop exits cleanly
server.close();
await Promise.all([reader.quit(), redis.quit()]);   // quit = flush pending replies, then close
process.exit(0);
```

Notes on the concepts:

- **`AbortController`:** a standard way to pass a cancellation flag to code. It is just a boolean with events.
- **`process.once`:** the first Ctrl+C is graceful. A second one falls back to Node's default and kills the process, so you are not stuck.
- **`quit()` vs `disconnect()`:** `quit` sends the Redis QUIT command and waits for queued commands to finish. That matters because the result publish for the last job is one of them.

### Timing

Worst-case shutdown time is **up to 5s** (the block timeout) **plus the job's duration**. The grace period must exceed that, so in the Deployment:

```yaml
spec:
  template:
    spec:
      terminationGracePeriodSeconds: 120   # longest job you expect + a margin
```

A job running longer than that is SIGKILLed anyway, so decide your maximum job length.

### Gotchas

- **PID 1 and signals:** in a container, your process is PID 1, and Linux does not apply default signal behavior to PID 1. Without a handler, SIGTERM is ignored and you wait out the full grace period. Explicit handlers fix this for the worker, because its `CMD ["node","index.ts"]` runs node directly.
- **`core` has a related issue:** its command is `sh -c "npm run migrate up && node index.ts"`. There `sh` is PID 1 and does not forward signals to `node`. Changing the end to `... && exec node index.ts` replaces the shell with node.
- **Hard crashes remain:** OOM kills, node failures and SIGKILL bypass all of this. The second line of defense is **reclaiming idle pending entries** with `XAUTOCLAIM jobs job_consumer <me> 60000 0`, meaning "take entries nobody has acked for 60s". That gives at-least-once delivery, so a job can run twice. `core` already ignores updates after `done`/`failed`, which softens duplicates, but `eval` side effects cannot be undone. Treat it as a separate step.

---

## Part 2: RBAC

### The concepts

A pod calling the Kubernetes API authenticates with its **ServiceAccount**. Kubernetes mounts a token into every pod at `/var/run/secrets/kubernetes.io/serviceaccount/token` (plus `ca.crt` and `namespace`). The default ServiceAccount can do essentially nothing, which is why permissions must be granted explicitly.

Permissions have three pieces:

- **ServiceAccount:** the identity.
- **Role:** a list of allowed actions, scoped to one namespace.
- **RoleBinding:** attaches a Role to an identity.

### The manifests (added to `k8s/job-worker.yaml`)

```yaml
apiVersion: v1
kind: ServiceAccount
metadata: { name: core, namespace: job-worker }
---
apiVersion: rbac.authorization.k8s.io/v1
kind: Role
metadata: { name: worker-scaler, namespace: job-worker }
rules:
  - apiGroups: ["apps"]
    resources: ["deployments"]
    resourceNames: ["worker"]
    verbs: ["get"]
  - apiGroups: ["apps"]
    resources: ["deployments/scale"]
    resourceNames: ["worker"]
    verbs: ["get", "patch"]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: RoleBinding
metadata: { name: core-scales-worker, namespace: job-worker }
subjects:
  - { kind: ServiceAccount, name: core, namespace: job-worker }
roleRef:
  { kind: Role, name: worker-scaler, apiGroup: rbac.authorization.k8s.io }
```

and in the `core` pod spec: `serviceAccountName: core`.

Why it is shaped this way:

- **Least privilege:** `resourceNames: ["worker"]` limits the rule to the single Deployment named `worker`. A compromised `core` cannot touch `frontend`, `postgres` or anything else. A Role (not a ClusterRole) cannot touch other namespaces.
- **Two rules because there are two reads:** `deployments/scale` is a **subresource** that exposes only the replica count, and PATCH on it changes only that. But it reports total replicas, not how many are *ready*. For ready, read the Deployment itself (`status.readyReplicas`), which needs `get` on `deployments`.
- **Replicas in the manifest:** the worker Deployment says `replicas: 1`, so every `kubectl apply` would reset a scaled-up value to 1. Remove the `replicas:` line from the worker Deployment (it defaults to 1 on first creation) so the app owns that number.

---

## Part 3: Endpoints in core

### Calling the API without a client library

The API server is at `https://kubernetes.default.svc`, and the env vars `KUBERNETES_SERVICE_HOST` and `KUBERNETES_SERVICE_PORT` are set in every pod. The cluster's certificate is signed by a private CA, so Node must trust `ca.crt`. Setting one env var does that for the whole process:

```yaml
env:
  - name: NODE_EXTRA_CA_CERTS
    value: /var/run/secrets/kubernetes.io/serviceaccount/ca.crt
```

Then plain `fetch` works. A small class, written to match the `JobRepository`/`JobQueue` interface style:

```ts
export interface WorkerScaler {
  get(): Promise<{ desired: number; ready: number }>;
  scale(replicas: number): Promise<void>;
}

export class KubernetesWorkerScaler implements WorkerScaler {
  private base = `https://${process.env.KUBERNETES_SERVICE_HOST}:${process.env.KUBERNETES_SERVICE_PORT}`;
  private url = `${this.base}/apis/apps/v1/namespaces/job-worker/deployments/worker`;

  // Re-read on each call: the projected token is rotated about hourly.
  private token() {
    return readFileSync("/var/run/secrets/kubernetes.io/serviceaccount/token", "utf8");
  }

  async get() {
    const res = await fetch(this.url, { headers: { Authorization: `Bearer ${this.token()}` } });
    if (!res.ok) throw new Error(`Kubernetes API ${res.status}`);
    const d = await res.json();
    return { desired: d.spec.replicas, ready: d.status.readyReplicas ?? 0 };
  }

  async scale(replicas: number) {
    const res = await fetch(`${this.url}/scale`, {
      method: "PATCH",
      headers: {
        Authorization: `Bearer ${this.token()}`,
        "Content-Type": "application/merge-patch+json",
      },
      body: JSON.stringify({ spec: { replicas } }),
    });
    if (!res.ok) throw new Error(`Kubernetes API ${res.status}`);
  }
}
```

**Merge patch** (`application/merge-patch+json`) sends only the field you change, so there is no read-modify-write race with Kubernetes updating the rest of the object.

### The endpoints

```
GET /api/workers  -> { desired: 2, ready: 1 }
PUT /api/workers  body { "replicas": 3 }  -> same shape
```

The controller logic:

- **Validate:** `replicas` must be an integer in `1..MAX_WORKERS` (an env var, default 3), otherwise respond 400. The upper bound matters because anyone who can reach the page can call this.
- **Not on Kubernetes:** if `KUBERNETES_SERVICE_HOST` is unset (Docker Compose), inject a `NoopWorkerScaler`, and the endpoints return **501 Not Implemented**. The controller depends only on the `WorkerScaler` interface, so tests and compose use a fake, as with the repository and queue.
- **API failures:** a 403 from the Kubernetes API (an RBAC mistake) should become a 502 with a clear message, not a crash.

### Remaining risks

- **Unauthenticated:** same as the rest of the app, but this one changes infrastructure. Add at least a shared-secret header (`X-Admin-Token` from a Secret) before the load balancer is public.
- **Capacity:** with the node near full CPU, extra replicas will be `Pending`. That is why the UI should show `ready` next to `desired`.
- **Scale-down picks any pod:** you cannot choose an idle one. That is the reason Part 1 comes first.

---

## Suggested implementation order

1. Part 1, graceful shutdown. It is independently useful, since any rollout restart currently risks stranding jobs.
2. Part 2, RBAC.
3. Part 3, endpoints in `core`.
4. The frontend control (a stepper or slider showing "Workers: N desired, M ready").
