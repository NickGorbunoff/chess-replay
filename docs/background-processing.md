# Background processing

## Background processing

The Nest HTTP API validates and registers analysis and generation requests in
PostgreSQL. A separate Nest application context runs BullMQ and has no HTTP
listener. Imports, game reads, and training stay available while the worker is
busy. The API can accept requests while Redis or all workers are offline.

### Local workers and Redis

Install [Python and Stockfish](analysis.md#install-python-and-stockfish), then run these
commands from the project root:

```sh
test -f .env || cp .env.example .env
npm ci
docker compose -f compose.yaml -f compose.dev.yaml up -d --wait postgres redis
npx prisma migrate deploy
npm run build
npm start
```

In a separate terminal:

```sh
npm run start:worker
```

For development, use `npm run dev` for the API, wait for the initial build, and
run `npm run dev:worker` in another terminal. Both watch the compiled app
produced by the API's TypeScript watcher. Start the frontend separately with
`npm --prefix frontend run dev`. Use Ctrl+C to stop the worker and API.
`docker compose -f compose.yaml -f compose.dev.yaml stop postgres redis` stops the services and preserves the
`postgres-data` and `redis-data` named volumes.

The Compose Redis port is loopback-only. Redis 8 uses append-only persistence
with a one-second fsync interval and `noeviction`. A crash can lose recent Redis
writes and Redis can become unavailable if it runs out of memory or disk space.
PostgreSQL retains authoritative operations, analysis, puzzles, and training
data. Use a distinct queue prefix for each database sharing Redis.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `REDIS_URL` | `redis://127.0.0.1:6379` | Worker connection. Use a secret environment value for a password or TLS URL. |
| `QUEUE_PREFIX` | `chessreplay` | BullMQ namespace shared by workers using the same database. |
| `ANALYSIS_WORKER_CONCURRENCY` | 1 | BullMQ analysis processors per worker process, up to 16. |
| `GENERATION_WORKER_CONCURRENCY` | 1 | BullMQ generation processors per worker process, up to 16. |
| `ANALYZER_CONCURRENCY` | 1 | Combined execution slots across both queues within one worker, up to 16. The API has its own cap for synchronous move checks. |
| `JOB_MAX_ATTEMPTS` | 3 | Operation attempt budget, up to 10. |
| `JOB_BACKOFF_MS` | 2000 | Initial exponential retry delay, capped at five minutes with up to 20% jitter. |
| `JOB_RECONCILE_MS` | 1000 | Delay between bounded dispatch and lease-recovery passes. |
| `GENERATION_TIMEOUT_MS` | 60000 | Wall-clock limit for one generation attempt. |
| `WORKER_SHUTDOWN_MS` | 15000 | Time to drain before signalling active analyzer processes. |
| `ANALYZER_DIRECTORY` | `analysis` | Analyzer working directory relative to the project root. |
| `ANALYZER_PYTHON` | `<ANALYZER_DIRECTORY>/.venv/bin/python` | Python executable with the analyzer installed. |
| `STOCKFISH_PATH` | `stockfish` | Worker executable path or name on `PATH`. |
| `ANALYZER_REVISION` | `0.1.0` | Shared API/worker version. Bump when analyzer logic, dependencies, or the engine binary changes. |
| `ANALYZER_TIMEOUT_MS` | 90000 | Wall-clock limit for one analysis attempt. |
| `ANALYZER_STDOUT_BYTES` | 1048576 | Maximum analyzer standard output bytes. |
| `ANALYZER_STDERR_BYTES` | 65536 | Maximum analyzer diagnostic bytes. |
| `VITE_JOB_POLL_MS` | 1000 | Frontend status polling interval, 250–30000 ms. |

The default worker can run one analyzer at a time even with both queues busy.
More worker processes multiply capacity. Each active analysis uses the requested
Stockfish threads and hash table size, plus engine and Python overhead. The
existing request bounds allow up to 16 threads and 1024 MiB of hash per analysis.
Default settings use one thread and 16 MiB. Deploy identical revision, engine,
limits and retry configuration across workers sharing a queue. Start with one
worker and tune from measured CPU and memory. There is no cluster-wide limiter.

### Delivery and recovery

Both queues use the BullMQ job name `execute` with
`{"version":1,"operationId":"<uuid>","delivery":0}`. The queues are
`game-analysis` and `puzzle-generation`. Each transport ID is
`<operationId>-<delivery>`. PGN, settings, and results stay in PostgreSQL.
Redis retains up to 1,000 completed and 1,000 failed entries per queue, with age
limits of one hour and one day respectively. Cleanup runs when jobs finish.

The request commits the Analysis and BackgroundOperation together. Generation
registers one operation per analysis and generation settings. Pending
operations double as durable dispatch records. Each worker reconciles batches
of up to 25 pending and 25 expired operations at startup and periodically.
Publishing runs outside database transactions. A successful offer postpones
the next offer for at least 10 seconds. A missing or terminal transport job may
be offered again while PostgreSQL still requires it. This handles Redis data
loss and crashes between publishing and the next database update. Multiple
reconcilers use the same job ID and PostgreSQL arbitrates execution.
Analysis uses the operation lifecycle in the REST API and keeps the existing
`Analysis` row for result and puzzle eligibility. Deleting a game cascades to its
analysis, its operations and candidate progress in PostgreSQL.

| From | To | Trigger |
| --- | --- | --- |
| New | `QUEUED` | Durable request registration |
| `QUEUED`, `RETRYING` | `RUNNING` | Current delivery acquires the operation in PostgreSQL |
| `RUNNING` | `COMPLETED` | Fenced result commit |
| `RUNNING` | `RETRYING` | Recoverable error or expired lease, with attempts remaining |
| `RUNNING` | `FAILED` | Permanent error or exhausted attempts |
| `FAILED` | `QUEUED` | Explicit retry of an eligible failure, with a new attempt budget |

BullMQ handles transport and stalled redelivery. PostgreSQL owns retry budgets
and schedules exponential backoff so the policy survives Redis loss. Temporary
database, subprocess startup, execution timeout, and interrupted worker
failures may retry. Invalid PGN, invalid configuration, unsupported output and
size-limit failures are terminal. An invalid transport message is discarded
before claiming an operation. When connectivity prevents a claim, the attempt
budget is untouched and reconciliation resumes upon recovery.

Delivery is at least once. A duplicate delivery may arrive after a committed
result or while a lease is owned. PostgreSQL grants a fresh owner token and a
lease lasting the execution timeout plus 15 seconds. The owner and current
lease are checked before result writes. Expired operations transition to retry
or terminal failure with a new delivery number. An analysis result and its
mistakes commit together. For generation, each puzzle and its progress record
commit together, and retry resumes at the last committed half-move. Duplicate
execution can occur after lease expiry, but stale owners cannot commit and
unique constraints prevent duplicate persisted effects.

The worker starts no new work on shutdown. It drains running work for up to the
configured period, then aborts active subprocesses before closing connections.
The existing Node/Python stdin/stdout protocol and cancellation pipe are used.
If Python cannot exit promptly, the analyzer sends a POSIX process-group kill
after the cleanup grace period. After SIGKILL, leases and BullMQ stalled checks
allow a replacement worker to recover affected work. Redis and PostgreSQL
connections reconnect after a temporary outage. If downtime outlasts the
execution lease, a replacement attempt may rerun the analysis.

Worker logs include queue, job and operation IDs, source IDs, attempt, duration,
and sanitized failure codes. Counts for waiting, active, delayed, completed
and failed jobs are logged approximately once a minute when Redis is available.
PostgreSQL statuses drive the UI. Analysis reports lifecycle only because the
analyzer returns one final JSON result.
