# REST API

The API is available at `/api` through the Docker frontend, or directly on port 3000 in host development. Examples below use the host API. See [development](development.md) for startup.

## Dashboard summary

`GET /dashboard/summary?username=Hikaru` returns `{"games":10,"puzzles":5}`.
The username is required, trimmed, lowercased, and validated using the same
rules as game imports. Invalid input returns 400 `invalid_input`; database
failures return a sanitized 503 `database_error`.

`games` counts stored games where the player is White or Black. `puzzles`
counts the current exercise fingerprint in READY or REVIEW state where the
player is the side to move, matching `GET /puzzles` without a mode filter.
Both counts come from one PostgreSQL statement and share its snapshot. The
separate learner and training progress endpoints retain their existing context
and behavior; those responses can reflect a later database snapshot.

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

- `GET /games?username=hikaru&limit=20` returns `{"games":[...],"nextCursor":null}`. Each item has `id`, `provider`, `externalGameId`, `sourceUrl`, `whiteUsername`, `blackUsername`, `endedAt`, `createdAt`, and `updatedAt`, plus `latestAnalysisStatus`. Times are ISO 8601 strings. The optional username matches either color. The default page size is 20, and the maximum is 100.
- `latestAnalysisStatus` is null for games without analysis. Otherwise it is
  `QUEUED`, `RUNNING`, `RETRYING`, `COMPLETED`, or `FAILED`. The latest analysis
  is selected across all scopes by `createdAt DESC, id DESC`, as in the
  analysis history endpoint. Its analysis operation supplies the status when
  present. Legacy analyses use the status on the analysis record.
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

## Puzzle generation and retrieval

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

Start the app with the commands in [Run locally](development.md#local-setup-with-host-tools) and follow the
[browser smoke test](development.md#browser-smoke-test-with-real-data). The API can also be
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

Run the full suites in [Reproduce the CI checks locally](testing.md#reproduce-the-ci-checks-locally).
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
