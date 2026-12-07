# ChessReplay

ChessReplay is a backend-first project for turning mistakes from completed Chess.com games into personalized puzzles. The NestJS API imports recent games into PostgreSQL and exposes stored game metadata and PGN.

## Local setup

Install Node.js 24 LTS and Docker with Compose. If you use nvm, run `nvm install` and `nvm use` in the project directory.

```sh
cp .env.example .env
npm ci
docker compose up -d --wait
npx prisma migrate deploy
npm run dev
```

In a second terminal:

```sh
curl --fail-with-body http://localhost:3000/health
```

A ready instance returns HTTP 200 and `{"status":"ok","database":"up"}`. Each check executes `SELECT 1` through Prisma. A failed check returns HTTP 503 and `{"status":"unavailable","database":"down"}`. The app can recover after PostgreSQL comes back without an app restart.

The Compose credentials are local defaults. PostgreSQL is published on loopback port 5432 and uses a named volume. Set `PORT` in `.env` to change the API port. If port 5432 is occupied, change the host port in `compose.yaml` and match it in `DATABASE_URL`. The local setup uses the default `public` schema. Each app connection sets its PostgreSQL session time zone to UTC.

Use Ctrl+C to stop the API, then run `docker compose down` to stop PostgreSQL. The named volume persists across restarts.

On macOS and Linux, `npm run dev` generates the Prisma client and builds the API
on startup. TypeScript recompiles backend source changes and Node restarts Nest
after a successful emit. Type errors leave the last successful build running.
Restart the command after changing the backend `.env` or Prisma schema, and run
`npx prisma migrate deploy` when you add a migration. For a one-time production
build, use `npm run build` followed by `npm start`.

## Checks

```sh
docker compose config --quiet
npm run prisma:validate
npm test
```

`npm test` generates the Prisma client, compiles TypeScript, and runs the health tests and mocked Chess.com client tests. Run `npm run test:integration` for repository and REST API tests against PostgreSQL. Those API tests replace Chess.com HTTP responses with fixtures.

### PostgreSQL integration tests

```sh
npm ci
npm run test:integration
```

The npm command starts the dedicated `postgres-test` Compose service, waits for it to be ready, builds the app, and runs the tests. The service uses temporary storage on a separate PostgreSQL instance. It can run alongside the app database or on its own.

- `TEST_DATABASE_URL` is required. Copy its value from `.env.example` into your existing `.env` or export it in your shell before running the command. The Compose maintenance connection is `postgresql://chessreplay_test:chessreplay_test@127.0.0.1:55432/chessreplay_test_admin`. A shell value takes precedence over `.env`.
- Before connecting, the tests require the test host and port, test role, and maintenance database shown above. Each run creates a uniquely named `chessreplay_test_<id>` database on that instance, points Prisma migrations and the Nest test app at it, and drops only that database on teardown.
- `DATABASE_URL` remains the app's connection setting. The test process replaces it with the temporary database URL before running migrations or initializing Nest.

To stop only the test service:

```sh
docker compose stop postgres-test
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

## Analysis REST API

Install Python 3.14 and Stockfish and install the analyzer into `analysis/.venv` as shown above. The API uses that environment directly on macOS and Linux. Set environment overrides in `.env` when needed. Startup and the game API can run without the analyzer installed.

| Environment variable | Default | Purpose |
| --- | --- | --- |
| `ANALYZER_DIRECTORY` | `analysis` | Analyzer working directory |
| `ANALYZER_PYTHON` | `<ANALYZER_DIRECTORY>/.venv/bin/python` | Python executable with the analyzer and its dependencies installed |
| `STOCKFISH_PATH` | `stockfish` | Executable path or name on `PATH` |
| `ANALYZER_REVISION` | `0.1.0` | Bump when analyzer logic or its dependencies change |
| `ANALYZER_TIMEOUT_MS` | 90000 | Overall subprocess timeout in milliseconds, maximum 900000 |
| `ANALYZER_CONCURRENCY` | 1 | Active analysis slots per Node.js instance, maximum 16 |
| `ANALYZER_STDOUT_BYTES` | 1048576 | Maximum standard output bytes, up to 16777216 |
| `ANALYZER_STDERR_BYTES` | 65536 | Maximum diagnostic bytes, up to 1048576 |

`ANALYZER_DIRECTORY` and `ANALYZER_PYTHON` are optional. Their default and relative override paths resolve from the project root regardless of the launch directory. Setting only `ANALYZER_DIRECTORY` also changes the default Python path to that directory's `.venv/bin/python`. The adapter starts Python without a shell and sends PGN and settings as version 2 JSON through stdin. Version 2 includes saved training assessments. On timeout, disconnect, or shutdown it signals the POSIX process group containing Python and Stockfish. A missing group is harmless. An unexpected signal error fails the analysis. Diagnostics are drained within the byte budget and omitted from API responses and saved results.

### Endpoints

- `POST /games/:id/analyze` takes an optional JSON body. `scope` is `both` (default), `white`, or `black`. `settings` accepts the same keys and defaults as the CLI. The request waits for the analysis to finish or hit its timeout. Equivalent completed results return 200 with `reused: true`.
- `GET /games/:id/analyses` returns the game's analysis summaries newest first. Each summary has status, settings, engine and contract versions, analyzed positions, duration, timestamps, failure code, and mistake count.
- `GET /analyses/:id` returns a summary and its mistake candidates sorted by ply. Candidate evaluations retain their centipawn or mate representation. The same settings apply to all candidates in the analysis.

The IDs in these routes are UUIDs. Scope and color values in responses use uppercase. The completion response is:

```json
{"id":"32f8ff65-5173-46f2-aa86-a3fb55f62e5d","status":"COMPLETED","durationMs":680,"mistakeCount":1,"reused":false}
```

| HTTP | Code | Meaning |
| --- | --- | --- |
| 400 | `invalid_input` | Invalid UUID, scope, or settings |
| 404 | `game_not_found`, `analysis_not_found` | The requested resource does not exist |
| 409 | `analysis_running` | An equivalent analysis is running, with its ID in `analysisId` |
| 422 | `invalid_pgn` | The analyzer rejected the stored PGN |
| 429 | `analysis_capacity_reached` | This instance has no free analysis slots |
| 502 | `analyzer_failed`, `invalid_analyzer_output`, `analyzer_output_limit` | The subprocess failed or returned unusable output |
| 503 | `analyzer_unavailable`, `database_error`, `analysis_cancelled` | A local dependency failed or analysis was cancelled |
| 504 | `analyzer_timeout` | The overall or engine-operation timeout expired |

### Lifecycle and concurrency

PostgreSQL uniquely identifies a run by game, scope, and a fingerprint of normalized settings, contract version, analyzer revision, and the SHA-256 of the resolved Stockfish executable. The hash is cached in memory until file metadata changes. The actual engine name and version are read from UCI. Bump `ANALYZER_REVISION` on analyzer upgrades, including changes to custom engine wrappers that do not replace the wrapper file itself.

A request claims a `RUNNING` row before invoking Python. The process runs outside a database transaction. A successful result becomes `COMPLETED` in the same transaction that inserts all candidates. A failure becomes `FAILED` with a public failure code. If this update cannot reach PostgreSQL, the lease still allows recovery. A retry of an equivalent failed or expired run reuses its ID with a new attempt token. Only that token can complete or fail the row. The expiry is the subprocess timeout plus 30 seconds from the claim. An expired row stays visible as `RUNNING` until a POST reclaims it. Retries replace the previous attempt's status and failure details.

The in-memory concurrency cap applies to one application instance, while unique claims apply across instances sharing PostgreSQL. There is no queue. The API has no authentication and is intended for local use. An application crash may leave an external process running until the original process group terminates. The lease fences stale writes even in that case. Deleting a game cascades to its analyses and their candidates. History currently returns all equivalent identities for a game, without pagination or per-attempt history.

Nest sends a cancellation command over a separate pipe on timeout, client disconnect, shutdown, or
an output limit. Python asks an active Stockfish process to quit via UCI and confirms cancellation
after the engine exits. Nest gives Python up to one second for cleanup, then terminates the
process group if it is still running. This fallback uses Linux/macOS process groups. The standalone
CLI still accepts its original input and writes versioned JSON to stdout.

### Manual verification

From the repository root, finish the environment setup above, then apply migrations and start the API:

```sh
npx prisma migrate deploy
npm run build
npm start
```

In a separate shell:

```sh
imported=$(curl --fail-with-body --silent --show-error \
  --json '{"username":"Hikaru","limit":1}' http://127.0.0.1:3000/games/import)
game_id=$(printf '%s' "$imported" | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).gameIds[0]')
result=$(curl --fail-with-body --silent --show-error \
  --json '{"scope":"black","settings":{"depth":10,"max_positions":16}}' \
  "http://127.0.0.1:3000/games/$game_id/analyze")
printf '%s\n' "$result"
analysis_id=$(printf '%s' "$result" | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).id')
curl --fail-with-body "http://127.0.0.1:3000/games/$game_id/analyses"
curl --fail-with-body "http://127.0.0.1:3000/analyses/$analysis_id"
```

`npm test` exercises the adapter with a subprocess fixture. `npm run test:integration` uses real PostgreSQL and mocked analyzer results. Use `RUN_REAL_ANALYZER=1 npm run test:integration` after installing the analyzer to also run the REST smoke test with real Python and Stockfish. Run `pytest` from the activated Python environment for both the standalone unit and real-engine tests.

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

docker compose up -d --wait postgres-test
export TEST_DATABASE_URL=postgresql://chessreplay_test:chessreplay_test@127.0.0.1:55432/chessreplay_test_admin
export RUN_REAL_ANALYZER=1 ANALYZER_DIRECTORY="$PWD/analysis" ANALYZER_PYTHON="$PWD/analysis/.venv/bin/python"
report=$(mktemp)
node --test --test-reporter=tap test/games.integration.test.js | tee "$report"
grep -Eq '^ok [0-9]+ - real Python and Stockfish analysis through REST$' "$report"
```

The PostgreSQL run verifies a clean migration, a populated upgrade, rollback on historical duplicates, and the real REST analyzer. The last check requires the named smoke test to pass. Skipping it fails the CI step.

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

Generation reads the saved analysis. It creates one exercise per stored mistake without invoking
Python or Stockfish. PostgreSQL enforces a unique identity for the exercise and concurrent
requests reuse the same row. The UI follows all generation pages automatically. Historical
version 1 analyses generate review exercises. Run a fresh analysis to obtain graded exercises
with multiple answers. Older puzzle rows remain in the database and keep their detail links.
The training queue lists exercises generated with the current policy.

### Endpoints

- `POST /analyses/:id/puzzles/generate` requires a completed analysis. The optional JSON body
  accepts `limit` (1–10, default 5) and an exclusive `afterPly` cursor (default 0). Candidates are
  processed in ascending ply order. Follow `nextAfterPly` until it is null. The response includes
  `createdCount`, `existingCount`, `reviewCount` (across both new and existing exercises on the page),
  `puzzleIds`, and `nextAfterPly`. The legacy `rejectedCount` and `rejections` fields stay empty.
  A partial failure includes confirmed counts in `progress` and keeps committed exercises.
  Repeat the same request to retry. Adjust the improvement threshold on the analysis request.
- `GET /puzzles` lists both exercise modes. Filter by `gameId` and/or `username` of the player to
  move. Optional `limit` (1–100, default 20) and exclusive UUID `cursor` provide keyset pagination.
  Pass the returned `nextCursor` with the same filters to read the next page.
- `GET /puzzles/:id` returns the public metadata and `mode` (`solve` or `review`). No answer data is
  included in list and detail responses.
- `GET /puzzles/:id/review` returns `playedMove` and `lines` containing UCI moves, evaluations, and
  continuations. It is available for review exercises only.
- `POST /puzzles/:id/check` verifies legality through python-chess, then classifies the move from
  saved results. `outcome` is `correct`, `incorrect` (a checked, weaker move), or `unrated` (a legal
  move outside the comparison). The response also retains the boolean `correct` field. Review
  exercises return 409 `review_only`. Invalid UCI gives 400, an illegal move gives 422, and an
  unknown exercise gives 404. The check runs without Stockfish and reveals no other moves.

### Manual verification

Apply migrations and start the backend using the local setup above. Choose a stored game ID
from the Games page and run:

```sh
base=http://127.0.0.1:3000
game_id='YOUR_STORED_GAME_UUID'
analysis=$(curl -fsS --json '{"scope":"white"}' "$base/games/$game_id/analyze")
analysis_id=$(printf '%s' "$analysis" | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).id')
curl -fsS --json '{"limit":10}' "$base/analyses/$analysis_id/puzzles/generate"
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
docker compose up -d --wait postgres
npx prisma migrate deploy
npm run dev
```

In a second terminal:

```sh
npm --prefix frontend run dev
```

Vite applies React and CSS changes in the browser as you save them. Keep both
development commands running while editing the app.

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

1. On Dashboard, enter a public Chess.com username such as `Hikaru` and select
   **Import games**. Confirm that the stored-game total and import summary appear.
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
| First successful review | Stage 1, in 1 day |
| Second successful review | Stage 2, in 3 days |
| Third successful review | Stage 3, in 7 days |
| Fourth successful review | Stage 4, mastered with no next date |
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
  `availability` (`due` or `new`), `stage`, `cycleId` and `nextReviewAt`.
  Only graded exercises for the selected profile and its side to move are
  eligible. Due reviews come first by due time and puzzle ID ascending. New
  puzzles follow by ID ascending. Future, mastered and review-only exercises are
  excluded. The response omits solutions, played mistakes and principal variations.
- `POST /training/attempts` accepts `learnerId`, `puzzleId`, a lowercase UCI
  `move`, a client-generated UUID `idempotencyKey` and `cycleId` from the queue.
  Use JSON null for an unattempted puzzle. The response includes the attempt
  `id`, `correct`, `outcome` (`CORRECT`, `INCORRECT` or `UNRATED`),
  `attemptedAt` and resulting `stage`, `cycleId`, `status` and
  `nextReviewAt`. Use the returned cycle ID on the next attempt.
- `GET /training/progress?learnerId=<uuid>` returns `totalPuzzles` (all eligible
  graded exercises), `newPuzzles` (never attempted), `duePuzzles` (due now,
  including overdue), `scheduledPuzzles` (future), `masteredPuzzles` and
  `availablePuzzles` (new plus due). `totalAttempts` counts all recorded legal
  attempts. `correctAttempts` and `incorrectAttempts` count graded outcomes.
  `accuracy` is correct divided by correct plus incorrect, or null until there
  is a graded attempt.
- `GET /training/history?learnerId=<uuid>&limit=20` returns `{attempts,nextCursor}`,
  sorted by attempt time and ID descending. Each item includes the attempt and
  puzzle IDs, game ID, move number, color, submitted UCI move, outcome, attempt time,
  the half-move index (`ply`), and the stage and next review date after that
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
docker compose up -d --wait postgres-test
npm run build
node --env-file-if-exists=.env --test \
  --test-name-pattern='persists attempts and advances deterministically' \
  test/games.integration.test.js
```

The test applies migrations to a temporary database through `TEST_DATABASE_URL`,
moves the clock across each due date, and drops the temporary database afterward.
Set `TEST_DATABASE_URL` in `.env` as shown in `.env.example`. The application has
no clock override endpoint or review notification.
