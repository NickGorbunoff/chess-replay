# Architecture

## Components and data flow

The API and worker are separate NestJS processes in one modular monolith. Prisma
repositories own database access; controllers validate HTTP requests and delegate
to application services. The one-shot migration container applies committed
migrations before either process starts. PostgreSQL is the source of durable
state; Redis transports BullMQ jobs.

```mermaid
flowchart LR
  Browser[Browser: React app] -->|same-origin HTTP| Nginx[Nginx: static assets and SPA fallback]
  Nginx -->|/api proxy| API[NestJS API process]
  API -->|HTTPS: import| ChessCom[Chess.com Public API]
  API -->|Prisma| DB[(PostgreSQL)]
  API -->|JSON subprocess: checks and explanation facts| APython[Python analyzer]
  subgraph WorkerProcess[Background worker process]
    Worker[NestJS worker and BullMQ]
  end
  Worker <-->|jobs| Redis[(Redis)]
  Worker -->|Prisma: operations and results| DB
  Worker -->|JSON subprocess| WPython[Python analyzer]
  WPython -->|UCI| Stockfish[Stockfish process]
  Migrate[One-shot Prisma migrations] -->|schema migrations| DB
```

The API registers analysis and generation operations in PostgreSQL. The worker
reconciles pending operations, publishes and consumes BullMQ jobs, and commits
results to PostgreSQL. Analysis runs Python and Stockfish; generation uses
saved analysis and Python legality checks. For training, the API can invoke
Python directly for move verification and explanation facts. Python and
Stockfish are subprocesses, not independent HTTP services.

## Game persistence

- Prisma generates an internal UUID for each inserted game. PostgreSQL stores it as a native UUID primary key. External game IDs are text because their format depends on the provider.
- The Chess.com client prefers the normalized game UUID. When it is missing, the fallback is `url:` followed by the canonical Chess.com game URL, with the query and fragment removed. Known URL-only and UUID copies across fetched archives use one selection slot. Conflicting UUID mappings are rejected.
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
