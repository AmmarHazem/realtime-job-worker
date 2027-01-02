# Realtime job worker

An Express job intake, PostgreSQL job store, and Redis Streams worker. Requires Node 24 or Docker Compose.

See [How the job worker works](docs/how-it-works.md) for container, processing sequence, job lifecycle, and user flow diagrams.

```sh
docker compose up --build
```

Open the web UI at http://localhost:5173 to submit jobs and watch them progress live over SSE. The `frontend/` Vite app hot-reloads when you edit its source, and proxies `/api` to the core service.

Submit trusted JavaScript with `POST /api/jobs` and body `{"job":{"fn":"Promise.resolve(42)"}}` on port 3000. `GET /api/jobs` lists persisted jobs. The executor retains the existing `eval` contract and must only receive trusted code.

## Modules

- `core/app.ts` translates HTTP requests and responses. `Jobs` validates and submits jobs through injected persistence and queue interfaces.
- `PostgresJobs` owns SQL, including the rule that done and failed jobs ignore later updates.
- `JobProcessor` owns processing and terminal status reporting. Its executor can be replaced without changing Redis consumption.
- `shared/redis-stream.ts` owns stream publication, consumer-group setup, blocking reads, and acknowledgement after successful handling. Each process uses a separate connection for blocking reads so publication cannot deadlock behind a read.
- `index.ts` in each process constructs dependencies and starts the application.

Strings remain text in job results; other JSON-compatible values are JSON-encoded. Null and undefined produce an empty stream result, stored as SQL NULL. Serialization failures produce a failed job.

Delivery and persistence errors propagate and leave entries pending. The consumer reads new entries only; pending-entry reclamation and retries are not implemented. Database insertion and stream publication are separate writes, so publication failure can leave a pending database row. This refactor does not add an outbox or exactly-once execution.

## Checks

Run in both `core/` and `worker/`:

```sh
npm ci
npm run typecheck
npm test
```

The tests cover job validation, persistence/publication failures, execution and result encoding, and acknowledgement ordering. To run the integration test against an isolated, running stack, set `TEST_CORE_URL` and `TEST_REDIS_URL` when running core tests. It submits jobs and writes a late update to the results stream.

Docker builds use the repository root as their context to include the shared module:

```sh
docker build -f core/Dockerfile .
docker build -f worker/Dockerfile .
```
