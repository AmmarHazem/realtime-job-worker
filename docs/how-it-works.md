# How the job worker works

These diagrams describe the current implementation. Start with the containers for the big picture, follow one submission through the sequence, then use the lifecycle and user flow to understand job status and the interface.

## 1. Container diagram — what runs and how it connects

A container here means a running application or data store. The React application runs in the browser; Vite (development) or Nginx (production) serves its files and proxies API requests.

```mermaid
flowchart LR
    user["User"]
    ui["Browser app<br/>React: submit jobs, display results,<br/>adjust worker count"]
    web["Frontend server<br/>Vite :5173 / Nginx :80<br/>Serves UI and proxies /api"]

    subgraph backend["Job processing backend"]
        core["Core service · Node / Express :3000<br/>Validate submissions, persist jobs,<br/>consume updates, stream job lists"]
        db[("PostgreSQL :5432<br/>jobs table: durable job status and result")]
        subgraph redis["Redis :6379 · stream transport"]
            jobs["jobs stream<br/>Work queue"]
            results["jobs_results stream<br/>Status updates"]
        end
        worker["Worker service · Node<br/>Execute trusted JavaScript<br/>One job at a time per worker"]
    end

    k8s["Kubernetes API<br/>Optional: worker Deployment scaling"]
    user -->|"Uses"| ui
    web -->|"HTML, JavaScript, CSS"| ui
    ui -->|"HTTP /api requests and SSE connection"| web
    web -->|"Proxies /api"| core
    core -->|"Insert, update, query jobs"| db
    core -->|"Publish job"| jobs
    jobs -->|"Consumer group: job_consumer"| worker
    worker -->|"Publish processing, then done or failed"| results
    results -->|"Consumer group: job_producer"| core
    core -.->|"HTTPS: read / change worker replicas"| k8s
    k8s -.->|"Reconcile worker count"| worker
```

The core service is the only application that accesses PostgreSQL. Workers communicate through Redis, and the browser communicates through the core API. Each process uses a separate Redis connection for blocking reads. The worker's port 3001 is a listening socket used by Kubernetes TCP probes; jobs arrive through Redis rather than HTTP.

Docker Compose runs one worker. Kubernetes supports changing the desired count from 1 to 5 through the UI. The dashed links apply to Kubernetes deployments.

Sources: [Compose services](../docker-compose.yaml), [core startup](../core/index.ts), [worker startup](../worker/index.ts), [frontend proxy](../frontend/vite.config.ts), [production proxy](../frontend/nginx.conf), [worker scaling](../core/worker-scaler.ts).

## 2. Sequence diagram — how one job gets processed

The frontend server's proxy hop is omitted here for readability. Queue publication and status consumption run asynchronously: a job can start before the browser receives its submission response.

```mermaid
sequenceDiagram
    actor User
    participant UI as Browser / React
    participant Core as Core API + result consumer
    participant DB as PostgreSQL
    participant Queue as Redis: jobs
    participant Worker as Worker
    participant Updates as Redis: jobs_results

    User->>UI: Enter expression and click Submit job
    UI->>Core: POST /api/jobs {job: {fn}}
    Core->>Core: Validate non-empty string; generate ID and timestamp
    Core->>DB: INSERT job with status pending
    DB-->>Core: Saved job
    Core->>Queue: XADD {id, fn}
    Queue-->>Core: Published entry ID
    Core-->>UI: HTTP 200 {job: saved pending job}
    UI->>UI: Add job to list immediately

    Queue-->>Worker: XREADGROUP (job_consumer, new entry)
    Worker->>Updates: XADD status processing, empty result
    Worker->>Worker: await eval(fn); encode result
    alt Execution and encoding succeed
        Worker->>Updates: XADD status done, encoded result
    else Execution or encoding throws
        Worker->>Updates: XADD status failed, empty result
        Note over Worker: Error details are logged on the worker
    end
    Worker->>Queue: XACK original entry after final update publishes

    loop For each status update, independently of worker execution
        Updates-->>Core: XREADGROUP (job_producer, new update)
        Core->>DB: UPDATE status and result unless already done or failed
        DB-->>Core: Update query succeeds
        Core->>Updates: XACK status entry
    end

    Note over UI,Core: Dashboard loads GET /api/jobs and opens GET /api/jobs-live on mount
    loop Every 2 seconds while SSE connection is open
        Core->>DB: SELECT all jobs, newest first
        DB-->>Core: Job list
        Core-->>UI: SSE data: complete job list
        UI->>UI: Replace list; refresh badges, counts and results
    end
```

- Invalid submissions return HTTP 400 before insertion. Validation checks that `fn` is a non-empty string; it does not check JavaScript syntax.
- The insert and queue publication are separate writes. If publication fails, the request fails but a `pending` row can remain in PostgreSQL.
- Publishing a status update or applying it to the database can fail. The corresponding consumed Redis entry remains unacknowledged. Consumers read new entries only; pending-entry recovery and retries are not implemented.
- A worker acknowledges its job after publishing the terminal update, without waiting for the core service to persist that update. The core acknowledges each status update only after its database operation succeeds.
- Strings remain text; other JSON-compatible results are JSON-encoded. Empty results become SQL `NULL`. Failures currently have no stored error message.

Sources: [submission](../core/jobs.ts), [HTTP and SSE](../core/jobs.controller.ts), [execution](../worker/job-processor.ts), [Redis delivery and acknowledgements](../shared/redis-stream.ts), [persistence](../core/postgres-jobs.ts).

## 3. State diagram — persisted job lifecycle

These are the four stored job statuses. Labels describe updates applied by the core service; worker execution alone does not change the database.

```mermaid
stateDiagram-v2
    [*] --> pending: Job inserted into PostgreSQL
    pending --> processing: Core persists processing update
    processing --> done: Core persists done update
    processing --> failed: Core persists failed update
    pending --> done: Terminal update arrives without persisted processing
    pending --> failed: Terminal update arrives without persisted processing
    done --> [*]
    failed --> [*]

    note right of pending
        Saved, but not necessarily queued successfully.
        Publication failure can leave this state stuck.
    end note
    note right of processing
        Worker reported starting.
        A crash or delivery failure can leave it stuck.
    end note
    note right of done
        Execution and result encoding succeeded.
        Later status updates are ignored.
    end note
    note right of failed
        Execution or result encoding threw.
        Error details are only logged by the worker.
        Later status updates are ignored.
    end note
```

The normal path is `pending → processing → done/failed`. The database accepts a terminal update for any nonterminal row, so the direct transitions from `pending` are also possible when a processing update was not persisted. A two-second dashboard refresh can also make an ordinary job appear to jump directly from `pending` to `done` even when both updates were persisted.

Redis also uses the word “pending” for delivered but unacknowledged stream entries. That delivery bookkeeping is separate from the job's PostgreSQL status. There are no implemented `retrying`, `cancelled`, or `timed_out` job states, nor a job retry or cancellation API.

Sources: [status types](../shared/jobs.ts), [database update guard](../core/postgres-jobs.ts), [worker outcomes](../worker/job-processor.ts).

## 4. User flow — using the dashboard

The jobs list and worker controls load independently when the dashboard opens.

```mermaid
flowchart TD
    open["Open Job Worker dashboard"]
    open --> load["Load existing jobs and connect live updates"]
    load --> dashboard["View jobs, status counts and connection indicator"]
    dashboard --> input["Type JavaScript or choose an example"]
    input --> valid{"Expression non-empty?"}
    valid -->|"No"| disabled["Submit button disabled"]
    disabled --> input
    valid -->|"Yes"| submit["Click Submit job<br/>Button shows Submitting..."]
    submit --> accepted{"Request succeeds?"}
    accepted -->|"No"| error["Show submission error"]
    error --> input
    accepted -->|"Yes"| pending["New pending job appears immediately"]
    pending --> observe["Watch list refresh every 2 seconds"]
    observe --> status{"Latest job status?"}
    status -->|"pending / processing"| observe
    status -->|"done"| done["View done badge and non-empty result, if any"]
    status -->|"failed"| failed["View failed badge<br/>No error details stored"]
    done --> input
    failed --> input

    dashboard -.->|"Live connection drops"| reconnect["Show reconnecting<br/>Browser automatically retries SSE"]
    reconnect -.->|"Connection restored"| dashboard

    open --> workers{"Worker state endpoint available?"}
    workers -->|"No"| unavailable["Show scaling unavailable message<br/>Job submission remains usable"]
    workers -->|"Yes"| counts["View ready / desired workers<br/>Refresh every 3 seconds"]
    counts --> choose["Adjust desired workers: 1 to 5"]
    choose --> action{"Apply or reset?"}
    action -->|"Reset"| counts
    action -->|"Apply"| scale["Request worker scaling"]
    scale --> scaled{"Request succeeds?"}
    scaled -->|"Yes"| counts
    scaled -->|"No"| scaleError["Show scaling error"]
    scaleError --> choose
```

A displayed `failed` status is a job outcome; a submission error means the HTTP request failed. A submission error after database insertion can still leave a job visible later. Submitting again creates a new job; it does not retry the original job ID. Jobs can remain nonterminal indefinitely if execution hangs or delivery fails.

Sources: [dashboard](../frontend/src/App.tsx), [live updates](../frontend/src/useLiveJobs.ts), [worker controls](../frontend/src/WorkersCard.tsx), [worker polling](../frontend/src/useWorkers.ts), [API calls](../frontend/src/api.ts).
