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
- The Chess.com client prefers the normalized game UUID. When it is missing, the fallback is `url:` followed by the canonical Chess.com game URL, with the query and fragment removed. The repository takes the final external ID as input. If a record later gains a UUID, resolving the earlier URL-based identity is a separate importer concern.
- The unique index on `(provider, externalGameId)` enforces one row per source identity. A check followed by an insert would allow two callers to observe the same missing row. The repository inserts only the fields from `NewGame` using Prisma `createManyAndReturn` with `skipDuplicates`.
- When an insert conflicts with a concurrent import, PostgreSQL resolves the conflict first. The repository reads the stored row in a separate statement so it can see the committed winner. Duplicate requests return that row with its original PGN, metadata, and timestamps. If the winning write rolls back, a competing insert can succeed.

## Chess.com API client

The client uses the [Chess.com Published-Data API](https://www.chess.com/news/view/published-data-api). It fetches the archive index, then reads monthly archives sequentially from newest to oldest. It selects a completed standard rapid, blitz, or bullet game that includes the requested player and has PGN. Within a month, it compares end times and breaks ties by external game ID.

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
