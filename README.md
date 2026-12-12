# ChessReplay

ChessReplay is a backend-first project for turning mistakes from completed Chess.com games into personalized puzzles. The NestJS API imports recent games into PostgreSQL and exposes stored game metadata and PGN.

## Run with Docker

Install Docker Desktop or Docker Engine with BuildKit and the Compose plugin.
Run from the repository root:

```sh
docker compose up -d --build --wait
```

Open [http://localhost:8080](http://localhost:8080). The default stack publishes
only Nginx on loopback. Nginx serves the Vite production build, falls back to
`index.html` for client routes, and strips `/api` when proxying to Nest. Set
`APP_PORT` in the shell or an optional `.env` file to change the browser port.
The fresh-clone defaults work without an `.env` file.

| Operation | Docker command | Optional npm equivalent |
| --- | --- | --- |
| Start | `docker compose up -d --build --wait` | `npm run app:up` |
| Stop | `docker compose down` | `npm run app:down` |
| Restart | `docker compose down && docker compose up -d --wait` | `npm run app:restart` |
| Follow logs | `docker compose logs -f` | `npm run app:logs` |
| Show status | `docker compose ps -a` | `npm run app:status` |
| Build images | `docker compose build` | `npm run app:build` |

PostgreSQL and Redis keep the named `postgres-data` and `redis-data` volumes.
Normal shutdown and restart preserve games, analyses, exercises, training,
hint history, and pending operations. Redis keeps its AOF and uses
`noeviction`. Keep the same Compose project name to reuse those volumes.

PostgreSQL readiness triggers the one-shot `prisma migrate deploy` service.
API and worker startup require that migration to exit successfully. The worker
also waits for Redis. An exited `migrate` container with status 0 is expected.
If startup fails, run `docker compose ps -a` and inspect
`docker compose logs migrate api worker frontend`. Fix migration or connection
errors and rerun startup. Migrations do not reset existing data.

API and worker use the same non-root runtime image with Node.js 24,
Python 3.14 and Stockfish 19. The worker retains its normal shutdown deadline and
has a 330-second Compose stop allowance for the longest supported drain period
and cleanup. The migration image includes the locked Prisma CLI. The frontend
image contains Nginx and the static build. Docker selects the native platform
unless explicitly overridden. The build selects and verifies the official
universal Stockfish binary for Linux ARM64 or AMD64.

The host API listens on `127.0.0.1` by default. Set `API_BIND_ADDRESS` to an
explicit IPv4 or IPv6 address to override it. The API container binds to
`0.0.0.0` on the Compose network and has no published port.

Host `DATABASE_URL` and `REDIS_URL` apply to host commands. Containers use
`CONTAINER_DATABASE_URL` and `CONTAINER_REDIS_URL` with Docker DNS defaults
(`postgres` and `redis`). The bundled PostgreSQL password is a local demo
default. For a different password, set `CONTAINER_POSTGRES_PASSWORD` and the
matching `CONTAINER_DATABASE_URL` together, with URL encoding where required.
PostgreSQL applies the initialization password only to a new volume. The
existing analyzer and worker controls in `.env.example` apply to both modes.
Use `CONTAINER_ANALYZER_DIRECTORY`, `CONTAINER_ANALYZER_PYTHON`, and
`CONTAINER_STOCKFISH_PATH` for paths inside the image. No host paths are mounted
by default. The browser build uses a public fixed `/api` prefix.

### Local setup with host tools

Stop the full stack before switching to host development. Install Node.js 24
LTS (or run `nvm install` and `nvm use`) and follow the
[Python and Stockfish setup](#install-python-and-stockfish). Then run:

```sh
test -f .env || cp .env.example .env
npm ci
npm --prefix frontend ci
docker compose -f compose.yaml -f compose.dev.yaml up -d --wait postgres redis
npx prisma migrate deploy
npm run dev
```

Wait for the API build, then run `npm run dev:worker` and
`npm --prefix frontend run dev` in their own terminals. Use
[http://127.0.0.1:5173](http://127.0.0.1:5173) for Vite,
`curl --fail-with-body http://127.0.0.1:3000/health` for the API, and host IDE
run configurations for debugging. TypeScript rebuilds on save and Node restarts
the API and worker on successful builds. Vite applies frontend changes without
a rebuild of the Docker images. Restart after analyzer environment or Prisma
schema changes and apply new committed migrations with `npx prisma migrate deploy`.

The dev override publishes PostgreSQL and Redis on loopback only. If those
ports are occupied, set `HOST_POSTGRES_PORT` or `HOST_REDIS_PORT` and update the
corresponding host URL. Use Ctrl+C to stop the host processes and then
`docker compose -f compose.yaml -f compose.dev.yaml down` before switching back
to the full stack. Set `PORT` in `.env` and update Vite's `API_PROXY_TARGET` if
the host API port is occupied.

### Docker smoke checks and bundled notices

Run `sh scripts/docker-smoke.sh` for a fresh Compose project, isolated volumes,
and a dynamically assigned loopback port. It checks migrations, SPA fallback,
API readiness through Nginx, non-root runtime processes, and the actual Python
and Stockfish installations. GitHub Actions runs this check on native Linux
AMD64 and ARM64 runners. The local verification used native ARM64 and explicit
AMD64 emulation under Docker Desktop on Apple Silicon. Native AMD64 execution
has not been verified locally.

The runtime image bundles the unmodified official [Stockfish 19 release
binaries and matching source](https://github.com/official-stockfish/Stockfish/releases/tag/sf_19).
Release notices, including GPLv3 and author information, are installed under
`/usr/local/share/doc/stockfish`. The analyzer venv retains the licenses and
copyright metadata included by [python-chess 1.999](https://pypi.org/project/python-chess/1.999/)
and [chess 1.11.2](https://pypi.org/project/chess/1.11.2/). PyPI provides the exact
source distributions. python-chess is licensed GPL-3.0-or-later.

Before distributing images, confirm that recipients can obtain complete
corresponding source for the shipped GPL-covered components, including
applicable build inputs and Stockfish network files, and that notices are
available with the images. Use a distribution method permitted by
[GPLv3 section 6](https://www.gnu.org/licenses/gpl-3.0.html#section6). These source
references identify the shipped versions. The full license review is a separate task.

The frontend runs as the `nginx` user (UID 101), with writable `/tmp` for its
PID and `/var/cache/nginx` for request buffering. The Compose smoke test checks
these paths, the runtime UID, proxy readiness, and SPA routing.

The December 13, 2026 local Trivy scan using the existing database reports
remaining image vulnerabilities. The frontend image includes zlib 1.3.2-r1
with CVE-2026-4738 (medium, fixed upstream in 1.4-r0). The migration image
reports Debian package findings including OpenSSL CVE-2026-95690 and
CVE-2026-121481 without a fixed Debian version in that database, along with
other findings both with and without available fixes. Review image scan results
against current distribution advisories before publishing. The PostgreSQL and
Redis images were not rescanned for this change.

## Checks

```sh
docker compose config --quiet
npm ci
npm run prisma:validate
npm run lint
npm run format:check
npm run typecheck
npm test
```

Use `npm run lint:fix` for ESLint fixes and `npm run format` to apply
Prettier to backend TypeScript, JavaScript tests, and selected project configs.
The lint and type-check scripts generate the Prisma client on a clean checkout.
`npm run typecheck` checks the backend without emitting application JavaScript.
`npm test` generates Prisma, compiles TypeScript, and runs the unit tests, including
the lint configuration test. CI runs lint and formatting in `checks` and uses
the test build to check TypeScript and generate Prisma once.

The backend uses type-aware ESLint for TypeScript and syntax-level rules for
JavaScript tests. Type-only imports must preserve class tokens for NestJS
injection and decorator metadata. The generated Prisma client and historical
migrations are excluded from formatting and linting. TypeScript checks indexed
access and distinguishes omitted optional fields from explicit `undefined`.
`strict` already enables `noImplicitAny`, `strictNullChecks`, and
`useUnknownInCatchVariables`.

The linter detects common unsafe type and Promise operations, unused code, and
empty blocks, including catches and block-bodied rejection callbacks that only
contain comments. Review must still confirm that recovery is meaningful, causes
are preserved, and errors are reported once without sensitive data.
See [worker verification](#reproduce-the-ci-checks-locally) for Python, real
Stockfish, and PostgreSQL/Redis checks, and [frontend verification](#build-and-test)
for the browser and frontend checks.

### PostgreSQL and Redis integration tests

```sh
npm ci
npm run test:integration
```

The npm command starts the dedicated `postgres-test` and `redis-test` Compose services, waits for readiness, builds the API and worker, and runs the tests. These services can run alongside local development.

- `TEST_DATABASE_URL` is required. Copy its value from `.env.example` into your existing `.env` or export it in your shell before running the command. The Compose maintenance connection is `postgresql://chessreplay_test:chessreplay_test@127.0.0.1:55432/chessreplay_test_admin`. A shell value takes precedence over `.env`.
- Before connecting, the tests require the test host and port, test role, and maintenance database shown above. Each run creates a uniquely named `chessreplay_test_<id>` database on that instance, points Prisma migrations and the Nest test app at it, and drops only that database on teardown.
- Set `TEST_REDIS_URL=redis://127.0.0.1:56379`. Tests use a unique queue prefix and remove only those queues at teardown.
- `DATABASE_URL` remains the app's connection setting. The test process replaces it with the temporary database URL before running migrations or initializing Nest.

To stop only the test service:

```sh
docker compose stop postgres-test redis-test
```

## Game persistence

- Prisma generates an internal UUID for each inserted game. PostgreSQL stores it as a native UUID primary key. External game IDs are text because their format depends on the provider.
- The Chess.com client prefers the normalized game UUID. When it is missing, the fallback is `url:` followed by the canonical Chess.com game URL, with the query and fragment removed. Equivalent URL-only and UUID copies in an archive use one selection slot.
- PostgreSQL enforces a unique external ID per provider and a unique owner for every registered Chess.com URL. The importer reconciles both keys in a short serializable transaction and retries transient write conflicts. A later UUID updates the existing external ID while the internal ID, PGN, metadata, timestamps, and linked analyses stay intact. A later URL-only import still finds the game. A UUID seen with another URL registers that URL as an alias when it is unclaimed. Other providers continue to deduplicate by external ID alone.
- If the incoming UUID and URL resolve to different games, or a known URL is paired with a different UUID, the API returns HTTP 409 with `game_identity_conflict`. Both games and their links are preserved. Review the identities before attempting any data repair.

### Upgrading an existing database

The `20261205000000_chesscom_game_urls` migration backfills Chess.com URL aliases from stored canonical URLs. It stops before backfilling if historical rows share the same URL. PostgreSQL rolls back the migration, and the error identifies a conflicting URL and its Game IDs. This query lists all such groups:

```sql
SELECT "sourceUrl", array_agg("id" ORDER BY "id") AS "gameIds"
FROM "Game"
WHERE "provider" = 'chess.com'
GROUP BY "sourceUrl"
HAVING count(*) > 1;
```

Pause imports, back up the database, and inspect each group's PGN, UUID, and linked analyses. Establish which internal ID to retain and how to preserve all linked data before approving any manual reconciliation. The migration never chooses a survivor or changes the existing rows. Once the approved repair is complete, mark the failed migration as rolled back and redeploy:

```sh
npx prisma migrate resolve --rolled-back 20261205000000_chesscom_game_urls
npx prisma migrate deploy
```

## Chess.com API client

The client uses the [Chess.com Published-Data API](https://www.chess.com/news/view/published-data-api). It fetches the archive index, then reads monthly archives sequentially from newest to oldest. It selects a completed standard rapid, blitz, or bullet game that includes the requested player and has PGN. Within a month, it compares end times and breaks ties by external game ID.

A positive archive `end_time` and a decisive or drawn PGN movetext result (`1-0`, `0-1`, or `1/2-1/2`) are required. If a PGN `Result` header exists, it must agree with the movetext marker. Trailing PGN comments are ignored for this check. Games with missing completion data, an unfinished `*` marker, or contradictory PGN results are skipped. A malformed timestamp value still fails upstream response validation. The importer leaves full PGN and move validation to the Python analyzer.

The API uses a 5-second timeout per request, a 15-second deadline for the search, and at most six monthly archive requests after the index. The timeout covers response-body reads and the deadline includes waiting for other requests in the same process. The default User-Agent is `ChessReplay/0.1`. Set `CHESSCOM_USER_AGENT` to override it. The client does not retry or follow redirects.

The client limits decoded archive indexes to 256 KiB and decoded monthly
archives to 32 MiB. The larger monthly cap leaves room for busy accounts with
many annotated games. An individual PGN is limited to 256 KiB of UTF-8, leaving
room for comments and variations. Oversize replies fail as
`invalid_upstream_response`. Accepted PGNs are preserved in full. Before
starting Python, the application enforces the same PGN limit on stored data and
caps serialized analyzer input at 2 MiB to allow for JSON escaping.
Oversized stored input fails with `analyzer_input_limit`.

When a fetched archive associates several canonical URLs with a selected UUID,
the importer registers the aliases in the same transaction. The selection limit
still counts distinct games, and no extra archive is fetched to discover aliases.

## Games REST API

### Import

`POST /games/import` accepts a JSON object with `username` and an optional integer `limit` from 1 to 20. The default is 20. Usernames are trimmed and lowercased and must contain only ASCII letters, digits, underscores, or hyphens.

```json
{"username":"Hikaru","limit":1}
```

Example HTTP 200 response:

```json
{
  "username": "hikaru",
  "selectedCount": 1,
  "importedCount": 1,
  "existingCount": 0,
  "gameIds": ["32f8ff65-5173-46f2-aa86-a3fb55f62e5d"],
  "scanStatus": "complete"
}
```

Game IDs are returned newest first, including existing games. `scanStatus` is `complete` when the requested count was reached or all listed months were read. If fewer games exist, the response contains the available games. Zero selected games with `complete` means there were no eligible games. If the monthly cap or overall deadline stops a scan after the index was read, the status is `archive_limit_reached` or `deadline_reached`. The response contains only games selected from months read in full, even if that count is zero.

Upstream requests finish before database writes start. Games are written one at a time and existing rows retain their original contents. A write failure returns HTTP 503 with `code: "database_error"` and a `progress` object in the same shape as the success response. It includes the full `selectedCount` and only confirmed writes or lookups in the other counts and IDs. Earlier commits remain in PostgreSQL. If a connection fails after PostgreSQL commits, the write may already exist even if it is absent from `progress`. Retrying remains safe under the source identity constraint.

### List and details

- `GET /games?username=hikaru&limit=20` returns `{"games":[...],"nextCursor":null}`. Each item has `id`, `provider`, `externalGameId`, `sourceUrl`, `whiteUsername`, `blackUsername`, `endedAt`, `createdAt`, and `updatedAt`. Times are ISO 8601 strings. The optional username matches either color. The default page size is 20, and the maximum is 100.
- Sort order is `endedAt DESC, id DESC`. Pass `nextCursor` as `cursor` on the next request, keeping the same username filter. A null cursor means the end of the list. Pages reflect the database at the time of each request. Games inserted ahead of the cursor are visible when paging restarts.
- `GET /games/:id` returns the same fields plus the original `pgn`. The ID must be a UUID. An unknown UUID returns 404.

### Errors

Application errors contain a machine-readable `code` and a public `message`. Malformed JSON is rejected by the HTTP parser with 400 before the import handler runs. Database and upstream diagnostics stay out of responses.

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_input` | Invalid username, limit, cursor, or game ID |
| 404 | `player_not_found`, `game_not_found` | Missing Chess.com archive index or unknown stored game |
| 409 | `game_identity_conflict` | Chess.com UUID and URL do not identify one stored game. Earlier confirmed writes appear in `progress`. |
| 502 | `upstream_server_error`, `upstream_http_error`, `invalid_upstream_response`, `network_error` | Chess.com request failed, including when a listed month is missing |
| 503 | `rate_limited`, `database_error` | Chess.com returned 429 or a database operation failed |
| 504 | `request_timeout` | A request timed out or the deadline expired before the index was read |

### Manual verification

Start the app using the local setup above. In a separate terminal, import three games from a public profile, inspect the first page, and retrieve the original PGN for one game:

```sh
result=$(curl --fail-with-body --silent --show-error \
  --json '{"username":"Hikaru","limit":3}' http://127.0.0.1:3000/games/import)
printf '%s\n' "$result"
game_id=$(printf '%s' "$result" | node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).gameIds[0]')
first_page=$(curl --fail-with-body --silent --show-error 'http://127.0.0.1:3000/games?username=hikaru&limit=1')
printf '%s\n' "$first_page"
cursor=$(printf '%s' "$first_page" | node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).nextCursor')
curl --fail-with-body --get 'http://127.0.0.1:3000/games' \
  --data-urlencode 'username=hikaru' --data-urlencode 'limit=1' --data-urlencode "cursor=$cursor"
curl --fail-with-body "http://127.0.0.1:3000/games/$game_id"
```

## Python analysis prototype

The standalone analyzer accepts one completed standard-chess PGN and emits mistake candidates. It runs locally and is independent of the REST API and database.

### Install Python and Stockfish

Use Python 3.14. On macOS with Homebrew:

```sh
brew install python@3.14 stockfish
```

On Linux, use a Python 3.14 installation with `venv` support. If your distro does not package it, use a [Python 3.14 release](https://www.python.org/downloads/) and follow the build instructions in its source archive. Install Stockfish from your package manager, for example `sudo apt install stockfish` on Debian or Ubuntu, or use the [official Linux binary](https://stockfishchess.org/download/) for your CPU. If the binary is outside `PATH`, pass its path with `--stockfish` or set `STOCKFISH_PATH`. The prototype was tested with Stockfish 19.

From the repository root:

```sh
cd analysis
python3.14 -m venv .venv
source .venv/bin/activate
python -m pip install -c constraints.txt -e '.[dev]'
```

The editable install exposes `chessreplay-analyze` while keeping the source in the working tree. Direct dependencies and tool configuration are in `pyproject.toml`, and `constraints.txt` pins the resolved dependency versions.

### Run the analyzer

From the activated environment in `analysis/`:

```sh
chessreplay-analyze tests/fixtures/opera.pgn --side black --depth 12 --threshold-cp 150
cat tests/fixtures/short-mate.pgn | chessreplay-analyze --max-positions 7 -
chessreplay-analyze tests/fixtures/opera.pgn --player 'Paul Morphy' --max-positions 5
/usr/bin/time -p chessreplay-analyze tests/fixtures/opera.pgn --side black > /tmp/chessreplay-opera.json
```

Example PGN input:

```pgn
[White "Maple Knight"]
[Black "River Bishop"]
[Result "1-0"]

1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0
```

Without a side or player, the analyzer checks both colors. `--player` matches exactly one PGN name after trimming and case folding. `--max-positions` counts only positions selected by that filter and starts at the beginning of the game.

| CLI flag | JSON setting | Default |
| --- | --- | --- |
| `--depth` | `depth` | 12 plies of engine search |
| `--time-seconds` | `time_seconds` | 0.25 seconds of engine search per alternative |
| `--timeout-seconds` | `timeout_seconds` | 5 seconds for UCI operations, plus the search budget for a move search |
| `--threshold-cp` | `threshold_cp` | 150 centipawns, inclusive |
| `--max-positions` | `max_positions` | 100 selected positions |
| `--threads` | `threads` | 1 engine thread |
| `--hash-mb` | `hash_mb` | 16 MiB for Stockfish's hash table |

### Version 1 JSON contract

Pass `--json-input` to read JSON from a file or stdin. A request requires `version: 1` and a PGN string. Optional fields are `side` (`white` or `black`), `player` (a PGN header name), and `settings` (an object containing the fields above). Choose one of `side` and `player`. CLI setting flags override the corresponding JSON values. The executable is configured outside JSON.

```sh
chessreplay-analyze --json-input <<'JSON'
{"version":1,"pgn":"[Result \"1-0\"]\n\n1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0","side":"black","settings":{"max_positions":3}}
JSON
```

Example stdout response for an analysis that found no candidates:

```json
{
  "version": 1,
  "engine_version": "Stockfish 19",
  "analyzed_positions": 1,
  "settings": {
    "depth": 12,
    "time_seconds": 0.25,
    "timeout_seconds": 5.0,
    "threshold_cp": 150,
    "max_positions": 1,
    "threads": 1,
    "hash_mb": 16
  },
  "mistakes": []
}
```

Each candidate includes `ply` (one-based within the input game), `move_number` (the pre-move FEN's fullmove number), `color`, `fen`, `played_move`, `best_move`, `best_evaluation`, `played_evaluation`, `centipawn_loss`, `principal_variation`, and `settings`. Moves and the best line are in UCI notation. Evaluations use the side to move. A centipawn evaluation looks like `{"kind":"cp","value":-262,"winning":null}`. A mate evaluation uses `kind: "mate"`, a signed distance in moves, and an explicit `winning` boolean, including for mate distance zero. Centipawn loss is null when either evaluation is mate.

The unrestricted search finds a best move. If the played move differs, a second search restricts the root to that move using the same depth and time budget. Losing a forced win by mate or newly allowing a forced loss by mate qualifies independently of the centipawn threshold. Changes in mate distance alone are ignored.

On success the process exits with code 0 and prints one JSON document. Errors go to stderr and leave stdout empty. Exit codes are 2 for invalid input or arguments, 3 for engine startup, protocol, or process failures, 4 for timeouts, and 130 for interruption during analysis.

`engine_version` is the UCI engine name, including the version reported by Stockfish. It is an additive field in the version 1 response.

### Test and limitations

```sh
ruff check .
ruff format --check .
mypy
pytest -m 'not integration'
STOCKFISH_PATH="$(command -v stockfish)" pytest -m integration
```

The engine integration tests skip when Stockfish is absent and `STOCKFISH_PATH` is unset. An explicitly configured missing binary fails the tests. Tests use local PGN fixtures and never call Chess.com.

Searching every position can be CPU-intensive. A position needs one or two searches, each bounded by the search budget plus its timeout allowance. UCI startup, configuration, and shutdown add their own overhead. Hash size limits the main hash table, while total engine memory includes binaries, evaluation assets, and other overhead. A strict whole-game wall-clock limit is not implemented.

Time-limited searches can reach different depths on different hardware. Engine version, hash reuse, and search limits can change candidates. The analyzer accepts standard-chess main lines, including a valid starting FEN, and skips PGN comments and side variations for analysis. It uses a heuristic for significant score changes and does not validate candidate suitability as a puzzle.

## Background processing

The Nest HTTP API validates and registers analysis and generation requests in
PostgreSQL. A separate Nest application context runs BullMQ and has no HTTP
listener. Imports, game reads, and training stay available while the worker is
busy. The API can accept requests while Redis or all workers are offline.

### Local workers and Redis

Install [Python and Stockfish](#install-python-and-stockfish), then run these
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

### Analysis REST API

- `POST /games/:id/analyze` takes an optional body with `scope` (`both`, `white`,
  or `black`) and `settings` using the existing analyzer contract. It returns 202
  for a newly registered or pending analysis, with a `Location` header and
  `statusUrl`. Equivalent pending requests share the same analysis ID. An
  already completed or failed analysis returns 200 with its current status
  and `reused: true`. A failed response here describes stored state.
- `GET /games/:id/analyses` returns the game's analysis summaries newest first.
  `GET /analyses/:id` also returns mistake candidates sorted by ply. Both expose
  status, attempts, timestamps, settings, engine metadata, duration, mistake
  count, and sanitized failure information.
- `POST /analyses/:id/retry` returns 202 for a retryable failed operation.
  Active, completed, and permanent failures return 409. Invalid input returns
  400, missing resources return 404, and failed database registration returns 503.

```json
{"id":"32f8ff65-5173-46f2-aa86-a3fb55f62e5d","status":"QUEUED","durationMs":null,"mistakeCount":0,"reused":false,"statusUrl":"../../analyses/32f8ff65-5173-46f2-aa86-a3fb55f62e5d"}
```

Resolve the identical `Location` and `statusUrl` references against the full
URL of the initiating POST, including its path. This applies to analysis and
generation registration and retry responses. It keeps any Nginx or Vite API
mount prefix and uses the same scheme and host as the original request.

New analysis identity includes the game, side, normalized settings, contract,
and configured analyzer revision. The worker stores the actual binary SHA-256
and UCI engine name when it completes. The API can register work without the
engine installed, so deployments must bump `ANALYZER_REVISION` on engine changes.
With the default revision, equivalent legacy completed analyses remain
reusable by settings and scope. The migration preserves those results and
marks pre-queue running analyses interrupted. Submit those requests again to
register a new analysis. Analysis history has no per-attempt audit log or
pagination.

### Manual verification

Start PostgreSQL, Redis, the API, and worker as shown above. In another terminal:

```sh
base=http://127.0.0.1:3000
imported=$(curl -fsS --json '{"username":"Hikaru","limit":1}' "$base/games/import")
game_id=$(node -pe 'JSON.parse(process.argv[1]).gameIds[0]' "$imported")
analysis=$(curl -fsS --json '{"scope":"white","settings":{"depth":10,"max_positions":16}}' "$base/games/$game_id/analyze")
analysis_url=$(node -pe 'new URL(JSON.parse(process.argv[1]).statusUrl, process.argv[2]).href' "$analysis" "$base/games/$game_id/analyze")
curl -fsS "$analysis_url"
curl -fsS "$base/games/$game_id/analyses"
```

Repeat the status GET until `COMPLETED`. If it stays `QUEUED`, check
`docker compose ps postgres redis` and the worker logs. To verify an outage in
host development, stop Redis with `docker compose -f compose.yaml -f compose.dev.yaml stop redis`, register an
analysis with different settings, and confirm its queued status. Start Redis
again with `docker compose -f compose.yaml -f compose.dev.yaml up -d --wait redis`. The same URL will show the
operation after dispatch. To check worker recovery, stop only the worker and
restart `npm run start:worker`. Leave PostgreSQL and Redis running.

### Reproduce the CI checks locally

Use Node.js 24, Python 3.14, and Stockfish 19. CI uses the Linux x86-64 binary from [the official Stockfish 19 release](https://github.com/official-stockfish/Stockfish/releases/tag/sf_19) and verifies its SHA-256 before extracting it. On macOS, use the macOS binary or the Homebrew installation above and confirm the version.

From the project root in Bash:

```sh
set -euo pipefail
npm ci
npm run prisma:validate
npm test

export STOCKFISH_PATH="${STOCKFISH_PATH:-$(command -v stockfish)}"
"$STOCKFISH_PATH" --version | grep -E '^Stockfish 19([[:space:]]|$)'
(
  cd analysis
  python3.14 -m venv .venv
  .venv/bin/python -m pip install -c constraints.txt -e '.[dev]'
  .venv/bin/ruff check .
  .venv/bin/ruff format --check .
  .venv/bin/mypy
  .venv/bin/pytest -m 'not integration'
  .venv/bin/pytest -m integration
)

docker compose up -d --wait postgres-test redis-test
export TEST_REDIS_URL=redis://127.0.0.1:56379
export TEST_DATABASE_URL=postgresql://chessreplay_test:chessreplay_test@127.0.0.1:55432/chessreplay_test_admin
export RUN_REAL_ANALYZER=1 ANALYZER_DIRECTORY="$PWD/analysis" ANALYZER_PYTHON="$PWD/analysis/.venv/bin/python"
report=$(mktemp)
node --test --test-reporter=tap test/games.integration.test.js | tee "$report"
grep -Eq '^ok [0-9]+ - real Python and Stockfish analysis through REST$' "$report"
```

The integration run verifies clean migrations, dispatch after a Redis outage, competing workers, retries, stalled deliveries, graceful shutdown, and the real REST worker. The last check requires the named smoke test to pass. Skipping it fails the CI step.

## Training exercises

The version 2 game analysis first finds mistake candidates. For each candidate, Stockfish
discovers up to three strong moves with `MultiPV`. It then compares those moves, the played move,
and the original recommendation in one search with the original PGN history and a clean engine
search state. The comparison must provide complete scores at a common reported depth without upper or lower bounds.
Each search has a one-second limit. After 25 seconds of candidate assessment, any remaining
positions go directly to review.

An accepted centipawn move must be within 75 cp of the best compared move and improve on the
played move by the analysis threshold (150 cp by default). A forced win or avoidance of a forced
loss is evaluated separately from centipawns. Several verified strong moves can be accepted.
Each mistake keeps the comparison and its accepted UCI moves. If there are no confident answers,
its exercise is a review with the saved lines or the original analysis as a fallback.

Puzzle generation reads saved assessments and uses the existing python-chess
legality check for accepted moves. It does not run Stockfish another time.
Ambiguous and legacy positions remain review exercises. If the checker rejects
a saved answer as illegal, that position is recorded as rejected. An invalid
saved assessment is counted separately as a failed candidate. A temporary
database or process failure stops the attempt and retries the remaining work.
Committed exercises and counts remain available in the meantime.

### Endpoints

- `POST /analyses/:id/puzzles/generate` requires a completed analysis and returns
  202 with a generation ID and status URL in both the body and `Location`.
  Accepts `limit` (1–10, default 5) and an exclusive `afterPly` cursor (default 0).
  Use `{"all":true}` for a single operation across all remaining candidates.
  Equivalent requests return the existing operation and its current status.
- `GET /puzzle-generations/:id` returns lifecycle, timestamps, attempt count,
  total and processed candidates, created, existing, review, rejected and failed
  counts, confirmed puzzle IDs, rejections, and `nextAfterPly` when a bounded
  page has more candidates. The total is available once the worker counts
  eligible candidates. A failed operation may contain successful results.
- `GET /analyses/:id/puzzle-generations` returns at most 20 operations, ordered
  by creation time descending and ID descending as a tie-breaker. If the latest 20
  do not include the full-generation operation (`limit=0`, `afterPly=0`), an
  older full-generation operation replaces the twentieth entry. If none exists,
  the latest 20 are returned unchanged. `POST /puzzle-generations/:id/retry` returns 202 for a retryable failure.
  Retry resumes that operation and preserves its progress and puzzle IDs.
- `GET /puzzles` lists both exercise modes by default. Free practice can request
  only review exercises with `mode=review`. Filter by `gameId` and/or `username` of the player to
  move. Optional `limit` (1–100, default 20) and exclusive UUID `cursor` provide keyset pagination.
  Pass the returned `nextCursor` with the same filters to read the next page.
- `GET /puzzles/:id` returns the public metadata and `mode` (`solve` or `review`). No answer data is
  included in list and detail responses.
- `GET /puzzles/:id/review` returns `playedMove` and `lines` containing UCI moves, evaluations, and
  continuations. It is available for review exercises only.
- `POST /puzzles/:id/check` verifies legality through python-chess, then classifies the move from
  saved results. `outcome` is `correct`, `incorrect` (a checked, weaker move), or `unrated` (a legal
  move outside the comparison). The response also retains the boolean `correct` field. Review
  exercises return 409 `review_only`. Review scores have `evaluationQuality: "unverified"`
  and the UI presents the lines without numbers. Saved scores may be bounded or
  come from searches at different depths. Invalid UCI gives 400, an illegal move gives 422, and an
  unknown exercise gives 404. The check runs without Stockfish and reveals no other moves.

### Manual verification

Apply migrations and start the backend using the local setup above. Choose a stored game ID
from the Games page and run:

```sh
base=http://127.0.0.1:3000
game_id='YOUR_STORED_GAME_UUID'
analysis=$(curl -fsS --json '{"scope":"white"}' "$base/games/$game_id/analyze")
analysis_id=$(printf '%s' "$analysis" | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).id')
# Repeat this GET until the analysis is COMPLETED.
curl -fsS "$base/analyses/$analysis_id"
generation=$(curl -fsS --json '{"all":true}' "$base/analyses/$analysis_id/puzzles/generate")
generation_url=$(node -pe 'new URL(JSON.parse(process.argv[1]).statusUrl, process.argv[2]).href' "$generation" "$base/analyses/$analysis_id/puzzles/generate")
# Repeat this GET until generation is COMPLETED.
curl -fsS "$generation_url"
curl -fsS "$base/puzzles?gameId=$game_id"
```

With a solve exercise ID and a legal UCI move, use
`curl -fsS --json '{"move":"g1f3"}' "$base/puzzles/<id>/check"`.
For a review exercise, request `"$base/puzzles/<id>/review"` to get its saved lines.

## React frontend

The frontend lives in `frontend/` with its own npm lockfile. React and React Router
compose and route the Dashboard, Games, Game Review, and Training screens. Vite serves
the app during development and builds static files. `react-chessboard` renders the board
and handles pointer and touch input. `chess.js` replays PGN, reads FEN, and validates moves
locally. Zod validates API responses at runtime. Nest remains authoritative for puzzle
answers.

`frontend/src/features/` contains page-specific UI and state. `src/app/` holds navigation
and the selected player. `src/chess/` wraps the board and chess notation. `src/api/` holds
response schemas, native fetch, and request hooks. Read effects abort on cleanup.
Mutation hooks lock the request immediately and ignore results after unmounting.

### Run locally

Install Node.js 24 LTS and Docker. Set up Python 3.14 and Stockfish as described in
[Python analysis prototype](#python-analysis-prototype), then run these commands from
the repository root:

```sh
test -f .env || cp .env.example .env
npm ci
npm --prefix frontend ci
docker compose -f compose.yaml -f compose.dev.yaml up -d --wait postgres redis
npx prisma migrate deploy
npm run dev
```

Once the API compiles, run these in two more terminals:

```sh
npm run dev:worker
```

```sh
npm --prefix frontend run dev
```

Vite applies React and CSS changes in the browser as you save them. Game review
loads durable operation history when opened and polls only while the selected
operation is pending. Requests stay sequential, back off on temporary failures,
and are cancelled when you leave the page. A reload restores the saved job state.

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). By default, Vite forwards requests
under `/api` to `http://127.0.0.1:3000` and strips the prefix. For a different backend port,
copy `frontend/.env.example` to `frontend/.env` and set `API_PROXY_TARGET`.
`VITE_API_BASE_URL` configures the public same-origin path at build time. Keep credentials
out of `VITE_*` environment variables because Vite exposes them to the browser.

For an iPad on the same trusted local network, run
`npm --prefix frontend run dev -- --host 0.0.0.0` and open
`http://<dev-machine-lan-ip>:5173`. The tablet still talks to Nest through the Vite
proxy. The development stack has no authentication and is intended for local use.

### Build and test

```sh
cd frontend
npm ci
npm run lint
npm run format:check
npm run typecheck
npm test
npm run build
npx playwright install chromium
npm run test:e2e
```

Playwright owns port `4179` on loopback and uses the test-only
`/playwright-api` prefix. Its Vite server has no API upstream. Browser routing
rejects unmocked API and external requests, so a running development server is
never reused for these tests.

Vitest and React Testing Library exercise the UI against mocked HTTP responses.
Playwright checks the same flow in desktop Chromium, an emulated 820 × 1180 touch
tablet, and a mobile viewport, including dragging and tapping the board. GitHub Actions runs these checks
alongside the existing backend CI. Keep the existing backend verification commands
in [Reproduce the CI checks locally](#reproduce-the-ci-checks-locally).

Run `npm run preview` to preview the built app at `http://127.0.0.1:4173` with the same
proxy. For production, serve `frontend/dist` with an SPA fallback to `index.html`.
Route the configured API prefix to Nest before applying the fallback and strip the
prefix when forwarding.

### Browser smoke test with real data

1. On Dashboard, enter a public Chess.com username such as `Hikaru`. Use **View
   saved games** to open that player's library without importing, or **Import
   games** to fetch recent games from Chess.com. After importing, confirm that
   the stored-game total and import summary appear.
2. Open **Games**, choose a game, and use the move arrows and **Flip board**.
3. Choose the selected player's side and select **Start analysis**. After completion,
   select a mistake to go back to that position and choose **Generate exercises**.
4. Open **Training** for the selected player. In **Scheduled training**, play the
   original mistake from the game and confirm that the board resets. Play an accepted
   move and confirm that the solved position and the next review date appear. The game
   review page shows the played and recommended moves for the relevant ply.
5. Open **Attempt history**, reload the page, and confirm both attempts remain. Return
   to Dashboard to confirm that the puzzle is upcoming and the attempt counts are
   updated. **Free practice** also lets you try scheduled and mastered exercises.

Game totals on Dashboard traverse the existing cursor APIs. The Games
list requests analysis history per visible game because game metadata has no analysis
status field. Analysis and generation show a busy state and support manual history
refresh; runs can fail or time out, and the number of usable puzzles depends on the
game and search settings. Chromium tablet emulation covers touch and layout. Physical
iPad Safari remains a separate verification step.

## Persistent training

The NestJS Training module handles learner lookup, queue, attempts, statistics and
history. Its repository owns PostgreSQL access. The scheduler uses an injected
server clock and can be tested independently. The module reuses the saved exercise
and existing puzzle verifier. Stockfish is needed for generating exercises from
game analysis, and submitting an attempt uses the saved answers.

### Learner identity and storage

Each browser stores a random UUID in `localStorage`. The API resolves a learner
from that UUID and the selected, normalized Chess.com username. Switching back to a
profile in the same browser resumes its progress. PostgreSQL keeps progress across
API restarts. Clearing site data, opening another browser profile, or serving the
app from a different origin creates a new local identity. If browser storage is
unavailable, the UI warns that its temporary identity lasts only for the open page.

This local model provides no authentication or authorization. A public username
does not establish Chess.com account ownership. Anyone who obtains a learner ID
can access its progress through this API, and people sharing a browser profile
also share its local identity. Use the app on a trusted local network. An account
system can link existing learner IDs to an authenticated account through an
explicit linking step, with access checks on the server.

The migration adds `Learner`, append-only `PuzzleAttempt` history and one
`PuzzleReview` per learner and puzzle. A unique learner and key pair protects
idempotency, and review and attempt indexes support due lookups and history.
PostgreSQL stores times as `timestamptz`; the API serializes them in UTC. Deleting a
learner or source puzzle cascades to its attempts and review states. Importing
games does not depend on learner identity.

### Review rules

| Result | Stage and next review |
| --- | --- |
| New puzzle | Stage 0, immediately available |
| First independent successful review | Stage 1, in 1 day |
| Second independent successful review | Stage 2, in 3 days |
| Third independent successful review | Stage 3, in 7 days |
| Fourth independent successful review | Stage 4, mastered with no next date |
| Level 1 piece hint followed by a correct move | Keep the current stage and open a fresh cycle in 24 hours |
| Level 2 move or Level 3 explanation requested before solving | Reset to stage 0 at disclosure. An assisted solve opens a fresh cycle in 24 hours |
| Explain a completed successful attempt | Preserve the attempt, stage, and review date |
| Incorrect legal move | Stage 0, due immediately |
| Legal move with no saved assessment | Recorded as `UNRATED`. Existing stage and due date are preserved. A first such attempt keeps the puzzle immediately due at stage 0. |

Each day is 24 hours measured from the time of the successful attempt. A review
is due at its exact scheduled instant and remains due until the player succeeds.
Progress labels use the browser's locale for display. Invalid or illegal moves and
failed writes do not record attempts. If the connection breaks after a commit,
retry the same payload and key to recover the saved result.

Skipping advances only the current UI session and leaves the exercise available on
the next queue refresh. Free practice uses `POST /puzzles/:id/check` without
recording attempts or advancing reviews. This is how players can practice future,
mastered, and review-only exercises.

### Training API

- `POST /learners` accepts `{"browserId":"<uuid>","username":"Hikaru"}` and returns
  `{"id":"<learner-uuid>","username":"hikaru"}`. Repeating the request returns
  the same learner.
- `GET /training/queue?learnerId=<uuid>&limit=20` returns `{puzzles,nextCursor}`.
  Each puzzle includes `id`, `gameId`, `initialFen`, `color`, `moveNumber`,
  `availability` (`due` or `new`), `stage`, `cycleId`, `hintLevel`, and `nextReviewAt`.
  Only graded exercises for the selected profile and its side to move are
  eligible. Due reviews come first by due time and puzzle ID ascending. New
  puzzles follow by ID ascending. Future, mastered and review-only exercises are
  excluded. The response omits solutions, played mistakes and principal variations.
- `POST /training/attempts` accepts `learnerId`, `puzzleId`, a lowercase UCI
  `move`, a client-generated UUID `idempotencyKey` and `cycleId` from the queue.
  Use JSON null for an unattempted puzzle. The response includes the attempt
  `id`, `correct`, `outcome` (`CORRECT`, `INCORRECT` or `UNRATED`),
  `attemptedAt` and resulting `stage`, `cycleId`, `status` and
  `nextReviewAt`, plus the server-recorded `hintLevel`. Use the returned cycle ID on the next attempt.
- `GET /training/progress?learnerId=<uuid>` returns `totalPuzzles` (all eligible
  graded exercises), `newPuzzles` (never attempted), `duePuzzles` (due now,
  including overdue), `scheduledPuzzles` (future), `masteredPuzzles` and
  `availablePuzzles` (new plus due). `totalAttempts` counts all recorded legal
  attempts. `correctAttempts` and `incorrectAttempts` count all graded outcomes.
  `correctUnassisted`, `correctAssisted`, and `incorrectUnassisted` separate outcomes
  by recorded hint use. `accuracy` divides independent correct attempts by all
  independent graded attempts, or is null when that denominator is zero.
  `hintedCycles` counts cycles with at least one disclosure. `hintRequests` counts
  distinct levels per cycle. Post-solve explanations are excluded.
- `GET /training/history?learnerId=<uuid>&limit=20` returns `{attempts,nextCursor}`,
  sorted by attempt time and ID descending. Each item includes the attempt and
  puzzle IDs, game ID, move number, color, submitted UCI move, outcome, attempt time,
  the half-move index (`ply`), the recorded hint level, and the stage and next review date after that
  attempt. In the browser, each row opens the recorded game at the position
  before that half-move.

Queue and history accept limits from 1 to 50. Pass the opaque `nextCursor` as
`cursor` on the next request or reload from the beginning to see current results.
The queue is live, so a newly due review ahead of the cursor appears on refresh.

Successful requests return HTTP 200. Malformed input returns 400, illegal moves
return 422, missing learners or ineligible puzzles return 404, and stale cycles,
not-yet-due or mastered reviews, and reused keys with changed payload return 409.
Database unavailability returns a sanitized 503.

Move verification happens before the transaction. The database transaction locks
the learner row, checks for a saved response, rechecks eligibility and the review
cycle, and writes the attempt and review together. A successful move changes the
cycle, so concurrent correct submissions cannot both advance it. The same key,
puzzle, move and submitted cycle return the original result, even if a later
attempt has already changed the schedule.

### Local verification

Start the app with the commands in [Run locally](#run-locally) and follow the
[browser smoke test](#browser-smoke-test-with-real-data). The API can also be
queried directly after generating puzzles for the selected username:

```sh
BROWSER_ID=$(node -p 'crypto.randomUUID()')
LEARNER_ID=$(curl -fsS http://127.0.0.1:3000/learners \
  -H 'Content-Type: application/json' \
  -d "{\"browserId\":\"$BROWSER_ID\",\"username\":\"Hikaru\"}" \
  | node -pe 'JSON.parse(require("node:fs").readFileSync(0, "utf8")).id')
curl -fsS "http://127.0.0.1:3000/training/queue?learnerId=$LEARNER_ID"
curl -fsS "http://127.0.0.1:3000/training/progress?learnerId=$LEARNER_ID"
curl -fsS "http://127.0.0.1:3000/training/history?learnerId=$LEARNER_ID"
```

To submit to the first queued puzzle, set `MOVE` to a legal UCI move for that
position. Rerun the same POST with the same variables to verify an identical
response. Fetch the queue again for the current cycle before submitting a
different move, and generate a fresh key for that submission.

```sh
QUEUE=$(curl -fsS "http://127.0.0.1:3000/training/queue?learnerId=$LEARNER_ID")
PUZZLE_ID=$(node -pe 'JSON.parse(process.argv[1]).puzzles[0].id' "$QUEUE")
CYCLE_ID=$(node -pe 'JSON.stringify(JSON.parse(process.argv[1]).puzzles[0].cycleId)' "$QUEUE")
printf 'UCI move: '
read -r MOVE
ATTEMPT_KEY=$(node -p 'crypto.randomUUID()')
curl -fsS http://127.0.0.1:3000/training/attempts \
  -H 'Content-Type: application/json' \
  -d "{\"learnerId\":\"$LEARNER_ID\",\"puzzleId\":\"$PUZZLE_ID\",\"cycleId\":$CYCLE_ID,\"move\":\"$MOVE\",\"idempotencyKey\":\"$ATTEMPT_KEY\"}"
```

Run the full suites in [Reproduce the CI checks locally](#reproduce-the-ci-checks-locally).
To exercise the complete review lifecycle immediately, use the fixed clock in the
PostgreSQL integration test. From the repository root with Node.js 24:

```sh
test -f .env || cp .env.example .env
docker compose up -d --wait postgres-test redis-test
export TEST_REDIS_URL=redis://127.0.0.1:56379
npm run build
node --env-file-if-exists=.env --test \
  --test-name-pattern='persists attempts and advances deterministically' \
  test/games.integration.test.js
```

The test applies migrations to a temporary database through `TEST_DATABASE_URL`,
moves the clock across each due date, and drops the temporary database afterward.
Set `TEST_DATABASE_URL` in `.env` as shown in `.env.example`. The application has
no clock override endpoint or review notification.

## Progressive hints and move explanations

Scheduled training offers three explicit levels. **Hint** highlights the
starting square of the stored canonical accepted move. **Show best move**
adds an arrow and any required promotion. **Explain why** shows SAN,
available engine evaluations, and the playable part of the verified line.
There is no automatic disclosure after a wrong move.

### Assistance lifecycle

`PuzzleHint` records the highest level and the first request time for each
level per learner, puzzle, and cycle. An internal sentinel represents an
unattempted puzzle. The first wrong or unrated move attaches its hint record
to the resulting cycle UUID. Older attempts default to level 0. The attempt
response and history include the highest level present when the move committed.

Hint writes and move submissions serialize using the existing learner row
lock. A hint that commits first affects the move. If the solve commits first,
a pre-solve hint request for that cycle returns 409. Content is prepared before
the transaction and returned after committing the receipt. A failed
computation, rejected request, or detected disconnect before commit leaves
no receipt. If connectivity fails after commit, the browser may miss the
response. Retry the same level to recover the content without recording it
twice. Queue reloads show the saved level, but require a new explicit request
before showing any hint content.

Levels 2 and 3 reset the stage even when the learner skips after revealing the
move. Wrong moves still keep the current cycle due and reset the stage.
Correct assisted moves close that cycle and schedule a new independent cycle
24 hours later. A Level 1 solve keeps the previous stage. Levels 2 and 3 leave
it at zero. Requests with a successful attempt ID can explain that solution
after the fact without changing its score or counting as hint use.

### Explanation provider

Stockfish supplies scores, recommendations, and candidate variations.
ChessReplay generates the human-readable text using deterministic templates.
The versioned context includes FEN, player color, original and canonical UCI
moves, their matching saved evaluations and lines, source engine settings and
version when available, and comparable centipawn loss. Scores retain the
perspective of the player to move. Mate scores stay separate from centipawns.
Legacy positions can omit evaluation details or a continuation.

Levels 1 and 2 use PostgreSQL data only. Level 3 uses the existing version 1
`--puzzle-json` protocol with operation `explain_facts` to validate and replay
both lines through python-chess. It validates the returned facts, applies the
existing subprocess limits, and uses the existing analyzer slot limit. There
is no open transaction during execution. The worker and Stockfish are not
needed for a hint on an already-generated puzzle.

The Python component computes SAN, captures, promotion, castling, en passant,
checks, checkmate, material change, and attacker/defender squares. The
provider describes observable facts such as a capture in a saved line or an
immediate mate. It does not infer a hanging piece, fork, pin, or a strategic
cause from attack geometry. When evidence cannot explain the preference, it
explicitly says so. Material points use conventional piece values. They are
separate from the engine score. Replay shows at most eight legal half-moves.

`ExplanationProvider` accepts this typed context and returns validated
`ChessExplanation` v1. Nest injects `DeterministicExplanationProvider`. A future
Ollama or OpenAI integration can provide another implementation behind that
interface and validate it against the same source facts and output contract.
Those integrations are separate tasks. ChessReplay currently needs no
external AI service or API key. Explanation rendering is inexpensive, so it
is regenerated on request without a cache or an additional queue.

### Hint API and manual checks

`POST /training/puzzles/:id/hints` accepts `{learnerId,cycleId,level}`. Use
`cycleId: null` for a new puzzle. The 200 response contains `level` and
`hintLevel` plus the content for that level:

- Level 1: `from`.
- Level 2: `from`, `to`, `move` in UCI, and `promotion` in UCI notation or null.
- Level 3: `explanation` with SAN, structured centipawn or mate scores, a summary,
  observations, a replayable continuation, and limitations.

To explain a successful attempt, send `{learnerId,attemptId,level:3}` instead.
This applies to the latest successful attempt while its next review is still
scheduled, or while the puzzle is mastered. At the due boundary or after a
newer solve, an old attempt returns HTTP 409 `stale_cycle`. Refresh the queue
and request current-cycle assistance explicitly.
Malformed payloads return 400, missing or ineligible resources return 404,
stale or ineligible cycles return 409, and subprocess capacity, failure, and
timeout use the existing sanitized 429, 502/503, and 504 responses.

Reuse the identifiers from [Local verification](#local-verification) with a
due or new puzzle:

```sh
for LEVEL in 1 2 3; do
  curl -fsS "http://127.0.0.1:3000/training/puzzles/$PUZZLE_ID/hints" \
    -H 'Content-Type: application/json' \
    -d "{\"learnerId\":\"$LEARNER_ID\",\"cycleId\":$CYCLE_ID,\"level\":$LEVEL}"
done
```

In the browser, request **Hint**, reload, and confirm the assistance level
remains visible. Request **Show best move** and **Explain why**, then play
the revealed move. The result should read **Assisted solution**. Solve a
different puzzle independently and select **Explain why** after solving.
Check **Attempt history** and the Dashboard to verify that the two solutions
are classified separately.

The API is intended for a trusted local environment. Public game analysis and
review pages can reveal moves, and a learner UUID is not proof of identity.
Normal scheduled training discloses hints only through this endpoint.
Free practice retains its stateless move checker.

### Explanation evaluation

The reusable corpus in `analysis/tests/fixtures/explanation-positions.json`
covers mate, material loss, fork-like and pin positions, defense, both sides,
promotion, en passant, and insufficient or corrupt continuations. From the
repository root:

```sh
(cd analysis && .venv/bin/pytest -q tests/test_move_facts.py)
npm test
npm run test:integration
```

Automated checks verify UCI and SAN, move legality, material changes, score
perspective, hint disclosure, and the assistance transitions. For human
review, read the explanation alongside the board, then judge clarity,
educational value, and whether every claim follows from the reported facts.
