# Observability and OpenTelemetry for the realtime job worker

A learning guide: what observability is, how OpenTelemetry (OTel) fits in, and how to add traces, logs, metrics and alerts to **this** app (`frontend → core → Postgres / Redis Streams → worker`).

> **Status of the code in this doc.** The snippets are written for this repo's stack (Node 24 strip-only TypeScript, ESM, Express 5, `pg`, node-redis 6) but have **not been run**. OTel package names and version support change often. Before copying, check the OpenTelemetry JS docs (`opentelemetry.io/docs/languages/js/`) and the "Things to verify" list in section 13. Nothing has been added to the app yet.

---

## 1. What observability is

**Monitoring** answers questions you thought of in advance ("is CPU above 80%?"). **Observability** is being able to answer questions you did *not* think of ("why did job `abc` take 40s only for Tuesday's submissions?") by looking at the telemetry the system emits.

Three kinds of telemetry (the "signals"):

| Signal | What it is | Good at | Bad at |
|---|---|---|---|
| **Metrics** | Numbers aggregated over time (`jobs_failed_total`, request latency percentiles) | Dashboards, trends, alerts. Cheap to store. | Telling you *which* request failed or why |
| **Traces** | The path of one request through every service, as a tree of timed **spans** | "Where did the time go?" and "which hop failed?" | Aggregates across millions of requests (use metrics) |
| **Logs** | Timestamped text/JSON events | The *why*: the error message, the stack trace | Seeing the shape of a request across services (unless they carry a trace ID) |

The real value comes from **linking them**: an alert fires from a *metric*, you jump to a *trace* showing the slow or failed request, and from the trace to the *logs* of that exact request.

### The debugging loop you'll use

```
 Alert (metric)  →  "error rate on core is 12% since 14:05"
      ↓
 Metrics dashboard →  which route? which service? when did it start?
      ↓
 Trace            →  one failing request: the worker span has an exception
      ↓
 Logs (same trace_id) →  the stack trace and the job input that caused it
```

---

## 2. What OpenTelemetry is (and isn't)

OpenTelemetry is a **vendor-neutral standard and set of libraries** for *producing and shipping* telemetry. It is **not** a place to store or view it.

| Piece | Role | In this project |
|---|---|---|
| **API** (`@opentelemetry/api`) | What your code calls to create spans, record metrics | Used in your own code (custom spans/metrics) |
| **SDK** (`@opentelemetry/sdk-node`) | Implements the API: samples, batches, exports | Started once at process boot |
| **Instrumentation** | Libraries that auto-create spans for `http`, `express`, `pg`, `redis`... | `@opentelemetry/auto-instrumentations-node` |
| **Exporter** | Sends data out, usually via **OTLP** (the OTel wire protocol) | OTLP over HTTP (`:4318`) or gRPC (`:4317`) |
| **Collector** | A separate process that receives OTLP, processes it (batch, filter, sample) and forwards it to backends | Optional locally, recommended in Kubernetes |
| **Backend** | Stores and visualises the data | Grafana + Tempo (traces) + Loki (logs) + Prometheus (metrics) |

Why the split matters: your code only speaks OTLP. You can swap the backend (Grafana, Jaeger, Datadog, Honeycomb, SigNoz) without touching the application.

```
 core ──┐                                      ┌─► Tempo      (traces)
        ├─ OTLP ─► Collector / LGTM ──────────┼─► Loki       (logs)
 worker ┘                                      └─► Prometheus (metrics)
                                                         │
                                                      Grafana  (dashboards, Explore, alerts)
```

### Vocabulary
- **Trace**: one end-to-end request, identified by a `trace_id`.
- **Span**: one timed operation inside a trace (an HTTP handler, a SQL query). Has a `span_id`, a parent, a start/end time, **attributes** (key/values), **events**, and a **status** (`UNSET`, `OK`, `ERROR`).
- **Context propagation**: carrying `trace_id`/`span_id` across a boundary so the other side continues the same trace. Over HTTP this is the `traceparent` header (W3C Trace Context).
- **Resource**: who produced the data (`service.name=core`, `k8s.pod.name=...`).
- **Cardinality**: the number of distinct label values on a metric. High cardinality (a label per job ID) blows up metrics storage. Put IDs on spans and logs, not on metric labels.

---

## 3. What a trace should look like in *this* app

A job crosses **five** processes/boundaries. Auto-instrumentation handles the HTTP and database hops, but **not** the Redis Stream hops:

```
frontend (browser) ──HTTP──► core ──XADD jobs──► Redis ──XREADGROUP──► worker
                                                                          │
core ◄──XREADGROUP results── Redis ◄──────────XADD results────────────────┘
  └─► UPDATE jobs (Postgres)  ──►  SSE /api/jobs-live ──► frontend
```

The trace you want to end up with:

```
POST /api/jobs                         core    SERVER
 ├─ INSERT jobs                        core    CLIENT (pg)
 └─ jobs publish                       core    PRODUCER
     └─ jobs process                   worker  CONSUMER     ← needs manual propagation
         ├─ eval job                   worker  INTERNAL     ← custom span
         └─ results publish            worker  PRODUCER
             └─ results process        core    CONSUMER     ← needs manual propagation
                 └─ UPDATE jobs        core    CLIENT (pg)
```

**Gap between producer end and consumer start = time the job sat in the queue.** That is one of the most useful numbers in the whole system.

The key lesson: **auto-instrumentation can't see across a message queue.** Redis Streams has no standard header, so you put the trace context *inside the message body* (section 6).

---

## 4. Step 1: Run a local backend

The easiest learning setup is Grafana's all-in-one image **`grafana/otel-lgtm`**: Grafana + Tempo + Loki + Prometheus + an OTel Collector in a single container. Add it to `docker-compose.yaml`:

```yaml
  lgtm:
    image: grafana/otel-lgtm:latest
    ports:
      - "3002:3000"   # Grafana UI (host 3002, because core already uses 3000)
      - "4317:4317"   # OTLP gRPC
      - "4318:4318"   # OTLP HTTP
    volumes:
      - lgtm-data:/data   # keep telemetry between restarts (check the image docs for the path)

volumes:
  lgtm-data:
```

Open `http://localhost:3002` (default login `admin` / `admin`). There is nothing to see until the services export data.

> **Resource note.** This image wants roughly 1–2 GB of RAM. It is for **local learning**. Do not deploy it to the DigitalOcean node. That node has no spare CPU (see section 11).

---

## 5. Step 2: Instrument core and worker

### Option A: zero code, just a flag and env vars (start here)

Install in **core** and **worker** (each has its own `package.json`):

```sh
npm i @opentelemetry/api @opentelemetry/auto-instrumentations-node
```

Run Node with the register hook. Because they use native TypeScript stripping, nothing else changes:

```sh
node --import @opentelemetry/auto-instrumentations-node/register index.ts
```

Configure it entirely with environment variables (compose or Kubernetes):

```yaml
environment:
  OTEL_SERVICE_NAME: core            # "worker" for the worker
  OTEL_EXPORTER_OTLP_ENDPOINT: http://lgtm:4318
  OTEL_EXPORTER_OTLP_PROTOCOL: http/protobuf
  OTEL_TRACES_SAMPLER: always_on     # 100% while learning
  OTEL_RESOURCE_ATTRIBUTES: deployment.environment=local
```

In `docker-compose.yaml` the core command becomes:

```yaml
command: sh -c "npm run migrate up && node --import @opentelemetry/auto-instrumentations-node/register index.ts"
```

Only the `node index.ts` part gets the flag. Don't use `NODE_OPTIONS`, or the migration step is instrumented too.

The `--import` flag matters: instrumentation must be loaded **before** `express`, `pg` and `redis` are imported, because it patches them as they load. Putting `import "./instrumentation.ts"` as the first line of `index.ts` is **not** reliable under ESM, since imports are hoisted and resolved before code runs.

### Option B: your own `instrumentation.ts` (needed for customisation)

Once you want to filter noisy routes, set a custom service version, or add a logs pipeline, create `core/instrumentation.ts`:

```ts
import { NodeSDK } from "@opentelemetry/sdk-node";
import { getNodeAutoInstrumentations } from "@opentelemetry/auto-instrumentations-node";

const sdk = new NodeSDK({
  // Exporters are picked up from the OTEL_* environment variables.
  instrumentations: [
    getNodeAutoInstrumentations({
      "@opentelemetry/instrumentation-fs": { enabled: false }, // very noisy
      "@opentelemetry/instrumentation-http": {
        // Don't trace the long-lived SSE stream or health traffic.
        ignoreIncomingRequestHook: (req) => req.url?.startsWith("/api/jobs-live") ?? false,
      },
    }),
  ],
});

sdk.start();

process.once("SIGTERM", () => {
  // Flush buffered telemetry before the pod dies.
  sdk.shutdown().finally(() => process.exit(0));
});
```

Run it with `node --import ./instrumentation.ts index.ts`.

Why ignore `/api/jobs-live`: that handler polls Postgres every 2 seconds for each connected client. Left alone it produces one never-ending trace with a pg span every 2 seconds per browser tab. That drowns real traffic.

Note the SIGTERM line. It lines up with the graceful-shutdown work in `docs/worker-scaling.md`: without a flush, the last few seconds of telemetry before every deploy are lost. Make sure only one place calls `process.exit`.

### What you get immediately

With Option A alone, each request to core produces a trace with an HTTP server span (`POST /api/jobs`), Express spans, and `pg` spans containing the SQL. Redis commands may appear as spans too (see section 13). Core and worker traces will be **separate**, which is what section 6 fixes.

---

## 6. Step 3: Connect the trace across the Redis Stream

Two small pieces of code: **inject** the current context into the message when publishing, **extract** it in the consumer.

### Core: publishing (`core/jobs.ts`, where `queue.publish({ id, fn })` is called)

```ts
import { context, propagation, trace, SpanKind, SpanStatusCode } from "@opentelemetry/api";

const tracer = trace.getTracer("core");

async function publishJob(job: { id: string; fn: string }) {
  return tracer.startActiveSpan(
    "jobs publish",
    { kind: SpanKind.PRODUCER, attributes: { "messaging.system": "redis", "messaging.destination.name": "jobs", "job.id": job.id } },
    async (span) => {
      try {
        const carrier: Record<string, string> = {};
        propagation.inject(context.active(), carrier);   // fills carrier.traceparent
        await queue.publish({ id: job.id, fn: job.fn, ...carrier });
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}
```

### Worker: consuming (where `processor.process(entry.id, entry.message)` is called)

```ts
import { context, propagation, trace, SpanKind, SpanStatusCode } from "@opentelemetry/api";

const tracer = trace.getTracer("worker");

async function handleEntry(entry: StreamEntry) {
  const parent = propagation.extract(context.active(), entry.message); // reads traceparent
  await tracer.startActiveSpan(
    "jobs process",
    { kind: SpanKind.CONSUMER, attributes: { "messaging.system": "redis", "job.id": entry.message.id, "messaging.message.id": entry.id } },
    parent,
    async (span) => {
      try {
        await processor.process(entry.id, entry.message);
      } catch (err) {
        span.recordException(err as Error);
        span.setStatus({ code: SpanStatusCode.ERROR, message: (err as Error).message });
        throw err;
      } finally {
        span.end();
      }
    },
  );
}
```

Do the same in reverse for the **results** stream (worker publishes, core consumes). Then the whole job is one trace.

### Gotchas specific to this repo
- **Don't put this in `shared/`.** `shared/` is copied to `/app/shared`, outside `core/` and `worker/`, so `import "@opentelemetry/api"` there would not resolve against either service's `node_modules`. Keep the OTel code in `core/` and `worker/`, and let `RedisStream` stay telemetry-free. Pass the extra fields through the plain `message` object, which it already forwards untouched.
- Message bodies are `Record<string, string>`, so `traceparent` (a string) fits without changing types.
- **Never put the job's `fn` (the code that gets `eval`-ed) in a span attribute or log.** It is user input and may contain secrets. Record the job `id` and its length or hash instead. This is the same class of mistake as the ServiceAccount token that was once logged in `worker-scaler.ts`.

---

## 7. Step 4: Metrics worth having

Auto-instrumentation gives you **HTTP request duration/count** and runtime metrics (event loop lag, heap). Add a few **business metrics** that describe the job system itself:

```ts
import { metrics } from "@opentelemetry/api";
const meter = metrics.getMeter("worker");

const jobsProcessed = meter.createCounter("jobs_processed_total", { description: "Jobs finished" });
const jobDuration   = meter.createHistogram("job_duration_seconds", { unit: "s" });
const queueWait     = meter.createHistogram("job_queue_wait_seconds", { unit: "s" });

// after a job finishes:
jobsProcessed.add(1, { status: ok ? "done" : "failed" });   // low-cardinality label only
jobDuration.record(seconds);
queueWait.record(startedAt - enqueuedAt);                    // include enqueuedAt in the message
```

| Metric | Type | Answers |
|---|---|---|
| `jobs_processed_total{status}` | counter | Throughput and failure rate |
| `job_duration_seconds` | histogram | How long jobs run (p50/p95/p99) |
| `job_queue_wait_seconds` | histogram | Are workers keeping up? |
| `jobs_pending` (observable gauge: `XLEN`/pending count) | gauge | Backlog size right now |
| HTTP server duration (auto) | histogram | Core latency per route/status |

**Do not** add a `job_id` label. Every job would create a new time series. IDs belong on spans and logs.

Use a *histogram* for durations, not an average. An average hides the slow tail; percentiles (p95, p99) show it.

---

## 8. Step 5: Logs that connect to traces

Today the services use `console.log`/`console.error` (plain text, no trace link). To make logs useful:

1. **Log JSON**, one object per line, with a level.
2. **Include `trace_id` and `span_id`** in every log line so you can go from a trace to its logs.
3. **Ship logs through OTLP** (or let the platform collect stdout, see below).

Simplest path in Node: use **pino**, plus the OTel pino instrumentation (already part of the auto-instrumentations bundle), which injects `trace_id`/`span_id` into each line when a span is active:

```ts
import pino from "pino";
export const log = pino({ level: process.env.LOG_LEVEL ?? "info" });

log.info({ jobId: job.id }, "job started");
log.error({ err, jobId: job.id }, "job failed");   // err serialised with stack
```

Two ways to get logs into Loki:
- **OTLP logs**: the SDK ships them directly to the Collector. This is the most "OTel-native" route.
- **Collect stdout**: in Kubernetes, an agent (the Collector's `filelog` receiver, Promtail or Grafana Alloy) reads container logs. This also catches crashes and logs from before the SDK started.

For a first pass, either works. Pick one so you don't get duplicates.

What to log:
- Job lifecycle at `info` (`submitted`, `started`, `finished`) with the `jobId`.
- Failures at `error`, with the error object and the `jobId`.
- Never log secrets, tokens, request bodies or job code.

---

## 9. Step 6: Errors. How they are recorded and where to look

### Recording them correctly
An exception that is caught and swallowed produces **no** error telemetry. Make sure each failure path does one of:
- `span.recordException(err)` and `span.setStatus({ code: SpanStatusCode.ERROR })`, which marks the span red in the trace.
- `log.error({ err, ... })`.
- Increments `jobs_processed_total{status="failed"}`.

Where this matters in the repo:
- **Worker**: `EvalJobExecutor` runs user code. A thrown error there should end the span with `ERROR` and mark the job `failed`.
- **Core**: Express 5 forwards rejected promises from async handlers to the error middleware. Add one final error handler that logs and records the error. Auto-instrumentation marks 5xx responses as errors; **4xx are not errors** by OTel convention (a client sending bad input isn't your fault).
- **Process-level**: `process.on("unhandledRejection")` and `uncaughtException` should log at `error` before exiting. Right now a crash only appears as a pod restart.

### Where to look in Grafana (`http://localhost:3002`)

| Question | Where | Query |
|---|---|---|
| Show me failing requests | **Explore → Tempo (TraceQL)** | `{ status = error }` |
| Only core, only slow | Explore → Tempo | `{ resource.service.name = "core" && duration > 1s }` |
| One specific job | Explore → Tempo | `{ span.job.id = "<uuid>" }` |
| Errors in the logs | **Explore → Loki (LogQL)** | `{service_name="worker"} \| json \| level="error"` |
| Logs for one trace | From the trace view, click **Logs for this span**, or in Loki `{service_name=~".+"} \| trace_id="<id>"` | |
| Error rate over time | **Explore → Prometheus** | e.g. `sum(rate(jobs_processed_total{status="failed"}[5m]))` |

Metric names produced by the SDK/Collector can differ slightly from what is written here (dots vs underscores, `_total` and unit suffixes). Open the **Metrics browser** in Explore to see the exact names in your setup before writing queries or alerts.

---

## 10. Step 7: Alerts

Grafana can evaluate queries on a schedule and notify you. Go to **Alerting → Alert rules → New alert rule**.

### Anatomy
1. **Query**: a PromQL/LogQL/TraceQL query returning a number.
2. **Condition**: `IS ABOVE 0.05`, and so on.
3. **Pending period** (`for: 5m`): how long it must stay true before firing. This avoids paging on a single blip.
4. **Contact point + notification policy**: where it goes (email, Slack, Discord or a generic webhook; use *Alerting → Contact points → New*). Route by labels, for example `severity=page` to your phone and `severity=ticket` to a channel.

### Starter alerts for this system

| Alert | Idea | Severity |
|---|---|---|
| **Job failure rate high** | `sum(rate(jobs_processed_total{status="failed"}[5m])) / sum(rate(jobs_processed_total[5m])) > 0.2` for 5m | page |
| **Core 5xx rate** | share of HTTP server requests with `status_code >= 500` over 5m is above 5% (use the exact auto-generated HTTP metric name) | page |
| **Queue is backing up** | `jobs_pending > 50` for 10m, or p95 `job_queue_wait_seconds` above 30s | ticket |
| **No workers consuming** | `sum(rate(jobs_processed_total[10m])) == 0` while `jobs_pending > 0` | page |
| **Any error log** | Loki: `sum(count_over_time({service_name="core"} \| json \| level="error" [5m])) > 0` | ticket (noisy, tune it) |
| **Pod crash looping** | Needs Kubernetes metrics (`kube-state-metrics`); `increase(kube_pod_container_status_restarts_total[15m]) > 3` | page |

Principles to avoid alert fatigue:
- **Alert on symptoms users feel** (failed jobs, slow jobs) more than on causes (CPU 80%).
- Every alert needs a clear action. If you'd ignore it, delete it.
- Use `for:` durations and rates, never a single data point.
- Add a `runbook_url` annotation pointing to "what to check first".

The quickest first alert to build for learning: the **"Any error log"** rule above, with a Discord/Slack webhook contact point. Then trigger it on purpose (submit a job whose code throws) and watch it fire.

---

## 11. Running this on the Kubernetes cluster

Locally, `otel-lgtm` is fine. For the DigitalOcean cluster there are two constraints from earlier in this project:
- The single node is at ~98% **requested** CPU. Anything you add has to fit, and the second worker is already `Pending` (see the CPU requests discussion).
- `maxSurge: 0` means rollouts briefly drop pods, so exporters must tolerate a missing endpoint.

Recommended path for the cluster:

1. **Don't self-host the whole stack on that node.** Use a hosted backend with a free tier (**Grafana Cloud**, Honeycomb, etc.) or add a second node first.
2. Run a small **OpenTelemetry Collector** as a Deployment in the `job-worker` namespace. Apps send OTLP to `http://otel-collector:4318`. The Collector batches and forwards to the hosted backend with its API key kept in a Kubernetes Secret.
3. Set the same `OTEL_*` env vars on the core and worker Deployments in `k8s/job-worker.yaml`.
4. Add `k8s.pod.name` and `k8s.namespace.name` as resource attributes via the downward API so you can tell worker replicas apart.
5. Keep the Collector's requests tiny (for example `cpu: 50m`, `memory: 64Mi`) and set a `memory_limiter` processor.

The Collector is where production teams do the heavy lifting: batching, retries, dropping noisy spans, adding Kubernetes metadata and **tail sampling** (keep 100% of errors and slow traces, 5% of the rest).

Because the CI/CD pipeline (see `docs/ci-cd-pipeline.md`) tags images with the commit SHA, set `service.version` to the SHA (`OTEL_RESOURCE_ATTRIBUTES=service.version=<sha>`). Then every trace and error shows **which deploy** produced it, which is the first question after any incident.

---

## 12. Reading telemetry and making sense of it: worked examples

### Example 1: "A job has been `processing` for 10 minutes"
1. **Find the trace**: Tempo, `{ span.job.id = "<id>" }`.
2. **Look at the span tree**. If it stops after `jobs publish` with no `jobs process` child, the job was never consumed (no workers, or the worker is down). If `jobs process` exists with no end, the worker died mid-job. Remember that pending-entry reclaiming isn't implemented (see the README), so a hard-killed worker strands the job.
3. **Check metrics**: is `jobs_pending` rising? Is `job_queue_wait_seconds` large? Are there any ready workers?
4. **Check logs** from the trace's worker span for the last line before it stopped.

### Example 2: "The site feels slow"
1. Metrics: HTTP duration p95 per route. Which route moved?
2. Open a slow trace for that route. The widest span is the culprit: a slow SQL query, a slow Redis call, or queue wait.
3. If the width is *queue wait* between producer and consumer, the bottleneck is worker capacity: scale workers (and mind the CPU limit).

### Example 3: "Error alert fired at 14:05"
1. Alert annotation links to the dashboard. Note which service and when it started.
2. Compare the start time to your deploy times (`service.version` changed?). A regression after a deploy is the most common cause.
3. Open an error trace, read the exception event on the red span, then read its logs.

### Reading a trace
- **Width of a span** = its duration. Look for the widest bar that has no children; that is where time is actually spent.
- **Gaps** between a parent's children = untraced time or waiting.
- **Red spans** = errors; open **Events** for the exception and stack trace.
- **Attributes** tell you the context (`db.statement`, `http.route`, `job.id`).
- **Span links and kinds** (`PRODUCER`/`CONSUMER`) show queue boundaries.

---

## 13. Things to verify before relying on this

I wrote this from knowledge of OTel JS, not by running it against your repo. Check:

1. **node-redis 6 instrumentation.** `@opentelemetry/instrumentation-redis` historically targeted older client majors. If you don't see Redis spans, that's the cause. The manual producer/consumer spans in section 6 cover the stream hops either way, and you can wrap other Redis calls by hand.
2. **Express 5 route names.** If spans are named `GET` instead of `GET /api/jobs/:id`, the Express instrumentation doesn't fully support v5 in your installed version. You can set the span name or `http.route` yourself in a small middleware.
3. **ESM auto-instrumentation.** Make sure `--import ...register` actually patches `pg` and `express` when loaded as ESM (in Node 24, this relies on `import-in-the-middle`). Quick test: start core, hit `GET /api/jobs`, and confirm a `pg` span appears in Tempo.
4. **`otel-lgtm` volume path and default credentials.** Check the image README.
5. **Exact metric names** (section 9 note). Use the metrics browser.
6. **Strip-only TypeScript.** Use `import type` for type-only OTel imports (for example `import type { Span }`), as in the rest of the project.

---

## 14. Suggested learning path

1. **Add `lgtm` to compose and Option A on core only.** Submit a job; find the HTTP and Postgres spans in Tempo.
2. **Add Option A to the worker.** Notice that the worker's traces are separate from core's. Understand why.
3. **Add inject/extract across the jobs stream.** Verify one trace spans both services. Then do the results stream.
4. **Switch to pino**, and click from a trace to its logs.
5. **Add 3 business metrics** and build a small Grafana dashboard: throughput, failure rate, queue wait p95.
6. **Make a job fail on purpose** (code that throws). Find it via `{ status = error }`, in Loki, and in the failure-rate panel.
7. **Create an alert** on the failure rate with a Discord/Slack contact point. Trigger it.
8. **Take it to the cluster**: Collector + hosted backend, `service.version` = commit SHA.
9. **Stretch**: browser tracing in the React app (`@opentelemetry/sdk-trace-web`) so the trace starts at the click and carries `traceparent` through nginx to core; tail sampling in the Collector; SLOs ("99% of jobs finish within 30s").

---

## 15. Cheat sheet

| I want to... | Signal | Tool |
|---|---|---|
| See how often something happens / alert on it | Metric | Prometheus, Grafana alerts |
| See where a single request spent its time | Trace | Tempo (TraceQL) |
| See why something failed | Log (+ span exception event) | Loki (LogQL) |
| Know which deploy broke it | `service.version` resource attribute | any |
| Follow a job across core → Redis → worker | Context propagation in the message body | section 6 |

**Environment variables to remember:** `OTEL_SERVICE_NAME`, `OTEL_EXPORTER_OTLP_ENDPOINT`, `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_TRACES_SAMPLER`, `OTEL_RESOURCE_ATTRIBUTES`, `OTEL_LOG_LEVEL=debug` (prints SDK diagnostics when nothing shows up).

**If nothing shows up in Grafana:** set `OTEL_LOG_LEVEL=debug`, confirm the endpoint is reachable from the container (`http://lgtm:4318` inside compose, not `localhost`), confirm the `--import` flag is really on the `node` command, and confirm the process exits cleanly (telemetry is batched and flushed on shutdown).
