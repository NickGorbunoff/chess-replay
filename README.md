# ChessReplay

ChessReplay is a backend-first project for turning mistakes from completed Chess.com games into personalized puzzles. The NestJS API imports recent games into PostgreSQL and exposes stored game metadata and PGN.

## Local setup

Install Node.js 24 LTS and Docker with Compose. If you use nvm, run `nvm install` and `nvm use` in the project directory.

```sh
cp .env.example .env
npm ci
docker compose up -d --wait
npx prisma migrate deploy
npm run build
npm start
```

In a second terminal:

```sh
curl --fail-with-body http://localhost:3000/health
```

A ready instance returns HTTP 200 and `{"status":"ok","database":"up"}`. Each check executes `SELECT 1` through Prisma. A failed check returns HTTP 503 and `{"status":"unavailable","database":"down"}`. The app can recover after PostgreSQL comes back without an app restart.

The Compose credentials are local defaults. PostgreSQL is published on loopback port 5432 and uses a named volume. Set `PORT` in `.env` to change the API port. If port 5432 is occupied, change the host port in `compose.yaml` and match it in `DATABASE_URL`. The local setup uses the default `public` schema. Each app connection sets its PostgreSQL session time zone to UTC.

Use Ctrl+C to stop the API, then run `docker compose down` to stop PostgreSQL. The named volume persists across restarts.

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

`ANALYZER_DIRECTORY` and `ANALYZER_PYTHON` are optional. Their default and relative override paths resolve from the project root regardless of the launch directory. Setting only `ANALYZER_DIRECTORY` also changes the default Python path to that directory's `.venv/bin/python`. The adapter starts Python without a shell and sends PGN and settings as version 1 JSON through stdin. On timeout, disconnect, or shutdown it signals the POSIX process group containing Python and Stockfish. A missing group is harmless. An unexpected signal error fails the analysis. Diagnostics are drained within the byte budget and omitted from API responses and saved results.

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

## Puzzle generation and training API

Nest reads mistake candidates from a completed analysis. For each candidate, Python reconstructs
the position with python-chess, checks that the side to move matches the candidate, and verifies that
both the played and recommended moves are legal and different. Stockfish searches the full
position, the played move alone, and all legal moves except the recommendation. Each search uses
the same depth, time, thread, and memory limits. The recommendation must still be the best move
and must meet both thresholds:

| Comparison | Default | Request field |
| --- | ---: | --- |
| Recommendation versus the played move | 150 centipawns | `minImprovementCp` |
| Recommendation versus the strongest other move | 75 centipawns | `minMarginCp` |

Both thresholds accept integers from 1 to 1000. Scores are relative to the side to move. A forced
win over a non-win or avoiding a forced loss counts as significant. Two wins or two losses by
forced mate do not qualify on mate distance alone. Search runs at up to depth 12 and 0.25 seconds
per search, using one thread and 16 MB of hash. These bounded searches are an estimate of whether
the move is unique at that budget.

Rejection reasons are `invalid_position`, `illegal_played_move`, `illegal_recommended_move`,
`identical_moves`, `recommendation_changed`, `insufficient_improvement`, and `ambiguous_solution`.
Python uses a version 1 JSON request and response for validation and move legality. The Nest adapter
reuses the existing output limits, process-group cleanup, and local concurrency budget. Generation
has one `ANALYZER_TIMEOUT_MS` budget for the batch, including checks between candidates. The move
check starts Python for legality and uses the stored UCI move for comparison. It does not start
Stockfish.

### Endpoints

- `POST /analyses/:id/puzzles/generate` returns HTTP 200 after processing the page. The optional JSON
  body has `limit` (1–10, default 5), `afterPly` (exclusive, default 0), and the thresholds above.
  Candidates are visited by increasing ply. Send `nextAfterPly` as `afterPly` with the same
  thresholds to process the next page. `null` means the last page. The response includes accepted
  IDs for both new and existing puzzles. Reused rejections still count toward `rejectedCount`.
  Empty pages return zero counts and empty arrays.
- `GET /puzzles` returns HTTP 200 with `{ "puzzles": [...], "nextCursor": null }` or a UUID for the
  next page. Supported query parameters are `gameId`, `username`, `limit` (1–100, default 20), and
  `cursor`. Use the same filters on subsequent requests. Ordering is by ascending internal UUID,
  with the cursor exclusive. Matching uses the normalized username of the player to move.
- `GET /puzzles/:id` returns HTTP 200 with the puzzle's `id`, `initialFen`, `color` (`WHITE` or
  `BLACK`), `gameId`, `playerUsername`, `ply`, `moveNumber`, and `createdAt`. The list returns
  the same fields. Only ready puzzles appear in either endpoint.
- `POST /puzzles/:id/check` accepts a JSON body such as `{"move":"g1f3"}`. Use lowercase UCI
  coordinates and include the promotion piece when applicable. HTTP 200 returns `{"correct":true}`
  for the accepted move or `{"correct":false}` for another legal move.

Example generation response:

```json
{
  "createdCount": 1,
  "existingCount": 0,
  "rejectedCount": 1,
  "puzzleIds": ["edb44846-0282-4c7a-8fc7-c563508fe27d"],
  "rejections": [{"ply": 24, "reason": "ambiguous_solution"}],
  "nextAfterPly": null
}
```

| HTTP status | Error code | Meaning |
| --- | --- | --- |
| 400 | `invalid_input` | Invalid UUID, cursor, username, settings, or UCI syntax |
| 404 | `analysis_not_found`, `puzzle_not_found` | Resource is missing or the puzzle is unavailable for training |
| 409 | `analysis_not_completed`, `puzzle_generation_running` | Analysis is incomplete or an equivalent generation has an active claim |
| 422 | `illegal_move` | Valid UCI notation for a move that is illegal in the position |
| 429 | `analysis_capacity_reached` | All local analyzer slots are occupied |
| 502 | `analyzer_failed`, `invalid_analyzer_output`, `analyzer_output_limit` | Python/Stockfish failed or returned unusable output |
| 503 | `database_error`, `analyzer_unavailable`, `analysis_cancelled` | Database or local analyzer unavailable, or execution cancelled |
| 504 | `analyzer_timeout` | Execution exceeded the time budget |

Errors have `code` and `message`. When a page fails during generation, the response also includes
`progress` in the same shape as the success body. Progress only counts outcomes confirmed before the
failure, and its `nextAfterPly` is null. Successfully saved outcomes remain committed. Retry the
same page with the original settings. A failed candidate is retryable immediately if its claim was
released, or after the lease expires if cleanup failed. Analysis status and request validation
errors occur before page processing.

### Persistence and limits

The `Puzzle` table links back to `Mistake`, then to `Analysis` and `Game`. Deleting the source
mistake cascades to its puzzles. The unique key is the mistake ID plus a fingerprint of normalized
settings, contract version, analyzer revision, and resolved Stockfish binary identity. PostgreSQL
uses this key to grant one claim per equivalent candidate. An attempt ID fences off an expired
worker after a replacement claims its row. Engine execution is outside database transactions.
Rejected candidates remain in the database with their reason and settings. The public listing
uses the `(status, id)` index and keyset pagination.

A successful attempt requires only the first move. The engine's continuation is saved for
diagnostics and omitted from training responses, together with the played move and solution.
The existing game and analysis endpoints still expose PGN and recommendations. This API has no
per-user access control, and it does not persist attempts. A different engine build, analyzer
revision, or threshold configuration can produce a separate outcome.

### Manual puzzle verification

Install and configure Python and Stockfish as above. From the repository root:

```sh
npx prisma migrate deploy
npm run build
npm start
```

In a second shell, import a game, analyze both sides, and generate the first page:

```sh
base=http://127.0.0.1:3000
imported=$(curl -fsS --json '{"username":"Hikaru","limit":5}' "$base/games/import")
game_id=$(printf '%s' "$imported" | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).gameIds[0]')
analysis=$(curl -fsS --json '{"scope":"both","settings":{"depth":12,"max_positions":80,"threshold_cp":100}}' \
  "$base/games/$game_id/analyze")
analysis_id=$(printf '%s' "$analysis" | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).id')
page=$(curl -fsS --json '{"limit":10,"minImprovementCp":125,"minMarginCp":70}' \
  "$base/analyses/$analysis_id/puzzles/generate")
printf '%s\n' "$page"
curl -fsS "$base/puzzles?gameId=$game_id&limit=10"
```

Recent games change. If a page contains no puzzles, call generation again with its
`nextAfterPly` as `afterPly`. If the analysis yields no usable candidate, repeat with another
`gameIds` entry. After getting a page with a puzzle, the following commands use the analysis
endpoint to identify a known right and wrong move for a development smoke test:

```sh
puzzle_id=$(printf '%s' "$page" | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).puzzleIds[0]')
puzzle=$(curl -fsS "$base/puzzles/$puzzle_id")
ply=$(printf '%s' "$puzzle" | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).ply')
mistakes=$(curl -fsS "$base/analyses/$analysis_id")
correct=$(printf '%s' "$mistakes" | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).mistakes.find(m => m.ply === Number(process.argv[1])).bestMove' "$ply")
incorrect=$(printf '%s' "$mistakes" | node -pe 'JSON.parse(require("node:fs").readFileSync(0,"utf8")).mistakes.find(m => m.ply === Number(process.argv[1])).playedMove' "$ply")
curl -fsS --json "{\"move\":\"$correct\"}" "$base/puzzles/$puzzle_id/check"
curl -fsS --json "{\"move\":\"$incorrect\"}" "$base/puzzles/$puzzle_id/check"
```

For automated verification, use the commands in [Reproduce the CI checks locally](#reproduce-the-ci-checks-locally).
The PostgreSQL suite uses a disposable database and includes generation, concurrent requests,
partial failures, pagination, and response fields. The real REST smoke also validates a controlled
puzzle and checks both answers. The Python suite includes mocked search results and separate
Stockfish tests for white and black positions.
