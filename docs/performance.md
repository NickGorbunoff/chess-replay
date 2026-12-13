# Local performance baseline

Measured on 13 December 2026 against `77ba940cfcf830fda246086c7fe54e95a46ee9ca`. The benchmark files instrument the release from a separate Compose overlay. All instrumentation and fixtures live under `benchmarks/`.

## Environment

| Component | Measured configuration                                                                                                                                                       |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Host      | Apple M1 Pro, 8 logical CPUs, 16 GiB RAM. macOS 27.2.1 (26B131)                                                                                                              |
| Docker    | Docker Desktop Engine 29.9.3, Compose v5.7.1, LinuxKit 7.0.14, ARM64, 8 VM CPUs and 7.75 GiB RAM                                                                             |
| Backend   | Node 24.24.0, NestJS 12.6.0, Prisma and Prisma PG adapter 7.10.1, node-postgres 8.23.1                                                                                       |
| Services  | PostgreSQL 18.7, Redis 8.10.3, BullMQ 6.7.13, ioredis 6.1.1                                                                                                                  |
| Worker    | One worker, analysis concurrency 1, generation concurrency 1, shared analyzer concurrency 1. Reconciliation every 1,000 ms, analyzer deadline 90 s, generation deadline 60 s |
| Analyzer  | Python 3.14.11, chess 1.11.2, native ARM64 Stockfish 19, analyzer revision 0.1.0                                                                                             |
| Frontend  | Nginx 1.30.9, React 19.3.1, React Router 8.5.3, Vite 8.4.1, Zod 4.6.7, Playwright 1.65.2                                                                                     |

Stockfish binary SHA-256 `bb6599ef38b7a4ae79200a601c40e81a854219a49dba78b1110e7eb4620609bf`. The image IDs and executable version output are captured by `benchmarks/environment.sh`.

## Reproduce

Run from the repository root with Docker Desktop or Docker Engine with Compose, Node.js 24 and the existing frontend Playwright dependency. The worker resource metrics use Docker's Linux cgroup v2 counters. Install the browser once if Playwright's Chromium is missing.

```sh
npm --prefix frontend ci
(cd frontend && npx playwright install chromium)

(
  set -eu
  results=$(mktemp -d "${TMPDIR:-/tmp}/chessreplay-performance.XXXXXX")
  export BENCHMARK_PROJECT="chessreplay-bench-$(date +%s)-$$"
  trap 'sh benchmarks/compose.sh down --volumes' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM
  printf 'Results directory %s\n' "$results"
  sh benchmarks/compose.sh up -d --build --wait --wait-timeout 120
  sh benchmarks/lightweight.sh "$results"
  sh benchmarks/release.sh "$results"
)
```

The generated project name scopes Docker networks, containers and volumes, and frontend publication uses an ephemeral loopback port. The wrapper ignores the development `.env`. The database and Redis have no published ports. The API's benchmark-only fetch preload returns two in-process JSON fixtures per import and rejects unexpected outbound fetches. Browser requests are restricted to the benchmark origin. Raw JSONL measurements, SQL with bind values, complete JSON query plans, environment details and extracted frontend assets go to the printed temporary directory. Setup builds can use package and image registries.

## Method

- PostgreSQL is seeded in place at 1,000, 10,000 and 50,000 games, with one analysis, mistake, ready puzzle and generation item per game and two completed background operations per game. The selected profile matches 20% of games. A quarter of its exercises have review state, half due and half scheduled, with two attempts per review. There are no synthetic hints. The synthetic rows require zero engine jobs.
- A Node HTTP driver in the API container exercises Nest via loopback over persistent connections. Each endpoint, scale and client count has three rounds of 100 requests after two requests per client for warm-up. Move validation uses three rounds of 20 requests and runs real python-chess legality checks. Clients issue the next request after reading and parsing the current response. Five- and ten-client move checks stress the existing single-slot limit with a bounded request count.
- Prisma's actual SQL and bind values are captured in a separate discovery pass. Each plan is replayed with `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`, one warm-up and five samples. The worker polls have historical data and zero due or expired rows. The games cursor is for the second page. Buffer counts below describe the last replay, and HTTP timings come from the separate load pass with capture disabled.
- Imports use fresh profiles with distinct game IDs and the same 20-game fixture. One import warms the code and ten are timed.
- The worker gets three independently registered jobs per batch. For each of analysis and puzzle generation, one batch warms up and three are measured. Background jobs use seven-ply PGNs with a single modified move to create a missed mate. Analysis uses White, depth 12, four positions and the default 250 ms search time, one thread and 16 MiB hash. Each generation requests one candidate after ply six. Timings use PostgreSQL lifecycle fields and BullMQ job timestamps. Throughput includes registration, dispatch and completion polling. Worker CPU is measured against one logical core, and memory is sampled from the worker cgroup every 25 ms.
- The direct Stockfish benchmark runs the analyzer CLI contract v2 for both sides on 7, 33 and 96 plies. The long fixture is a deterministic synthetic PGN. Settings are depth 10, 80 ms search time, 5 s engine operation timeout, 150 cp threshold, 100 position cap, one thread and 16 MiB hash. Each fixture and mode has one warm-up and three samples. Linux `wait4` measures Stockfish user plus system CPU time and peak resident memory through a pass-through UCI process. Cancellation measures from sending `cancel\n` on the real analyzer control pipe to CLI exit after the Stockfish child is reaped.
- Production Chromium navigations use a 1440 × 900 viewport and fresh browser contexts with a remembered selected profile. One visit warms each page, and three cold-context visits are measured at 50,000 stored games. Browser Resource Timing reports encoded body size and transferred bytes. The latter includes browser-reported HTTP header overhead. Bundle sizes come from the Nginx image's static files, with offline gzip shown separately.

## REST API

Cells show p50/p95/p99 in ms, followed by requests/s. Each read cell has 300 samples with 0% errors. The last column shows median JSON body bytes at 50,000 games.

| Endpoint          | Clients |                1,000 |                10,000 |                 50,000 | Body bytes |
| ----------------- | ------: | -------------------: | --------------------: | ---------------------: | ---------: |
| Games first       |       1 |    1.2/2.1/2.6 · 776 |     2.3/3.6/5.3 · 410 |      6.8/7.8/9.4 · 145 |      6,689 |
| Games first       |       5 |  3.2/7.3/8.0 · 1,318 |   2.9/5.0/7.9 · 1,528 |     7.2/8.4/10.6 · 683 |      6,689 |
| Games first       |      10 | 5.2/8.7/10.2 · 1,744 |   5.6/8.3/9.2 · 1,657 |   10.6/18.7/25.2 · 838 |      6,689 |
| Games cursor      |       1 |    0.9/1.6/2.5 · 962 |     2.2/3.6/5.8 · 413 |      6.7/7.7/8.5 · 147 |      6,689 |
| Games cursor      |       5 |  1.8/4.1/6.6 · 2,417 |   4.0/13.5/24.6 · 872 |     7.4/9.5/11.3 · 641 |      6,689 |
| Games cursor      |      10 |  4.1/6.9/8.2 · 2,183 | 5.8/13.1/22.5 · 1,387 |   10.0/15.4/16.8 · 902 |      6,689 |
| Game details      |       1 |  0.6/0.8/1.1 · 1,646 |     0.9/2.3/4.9 · 881 |    0.5/1.0/2.0 · 1,714 |        390 |
| Game details      |       5 |  0.9/1.6/4.4 · 4,603 |   1.4/2.4/4.3 · 3,254 |    0.8/1.2/2.7 · 5,906 |        390 |
| Game details      |      10 |  1.6/2.8/4.2 · 5,445 |   2.0/5.4/7.3 · 4,017 |    1.5/2.3/3.5 · 6,213 |        390 |
| Analysis status   |       1 |    1.5/2.2/4.0 · 598 |     1.8/2.5/3.7 · 518 |      1.4/2.1/2.4 · 657 |        802 |
| Analysis status   |       5 |  2.6/3.6/5.8 · 1,857 | 3.2/10.2/23.4 · 1,078 |    2.2/4.8/6.4 · 1,978 |        802 |
| Analysis status   |      10 | 4.9/8.9/10.7 · 1,858 |   8.7/23.4/32.0 · 897 |    4.6/7.0/8.0 · 2,003 |        802 |
| Generation status |       1 |    1.2/1.6/1.9 · 796 |     1.6/3.6/7.8 · 483 |      1.2/1.7/3.2 · 795 |        518 |
| Generation status |       5 |  2.0/3.1/5.6 · 2,310 |  3.6/9.3/15.5 · 1,139 |    2.2/3.1/3.8 · 2,211 |        518 |
| Generation status |      10 |  3.9/7.0/8.0 · 2,397 | 5.5/10.2/12.4 · 1,654 |    4.1/7.6/9.2 · 2,178 |        518 |
| Training queue    |       1 |    2.2/3.2/4.0 · 418 |   8.6/11.9/22.4 · 107 |    39.1/44.1/52.6 · 25 |      6,993 |
| Training queue    |       5 |  3.0/4.0/6.4 · 1,559 |    8.8/9.9/11.2 · 563 |    62.1/85.0/94.5 · 79 |      6,993 |
| Training queue    |      10 |  4.7/7.1/8.9 · 2,013 |  13.0/22.3/29.7 · 689 | 114.2/199.7/241.6 · 80 |      6,993 |
| Training progress |       1 |    1.9/2.9/6.0 · 478 |     6.5/8.0/9.2 · 152 |    29.5/31.6/39.0 · 34 |        308 |
| Training progress |       5 |  2.3/2.8/3.4 · 2,078 |    7.0/8.9/10.5 · 685 |   29.7/36.2/54.3 · 159 |        308 |
| Training progress |      10 |  3.6/5.3/6.2 · 2,612 |  11.8/23.6/31.5 · 738 |  46.5/91.0/112.0 · 186 |        308 |

Move validation uses 60 requests per cell. The 429 response code is `analysis_capacity_reached`. Successful latency percentiles are reported for the one-client runs. Under contention the faster rejections dominate the all-request distribution.

|  Games | Clients | Successful / 60 | 429 rate | Successful p50/p95/p99, ms | All requests p50/p95/p99, ms | Total / successful req/s |
| -----: | ------: | --------------: | -------: | -------------------------: | ---------------------------: | -----------------------: |
|  1,000 |       1 |              60 |       0% |          343.9/365.5/382.1 |            343.9/365.5/382.1 |                2.9 / 2.9 |
|  1,000 |       5 |               3 |      95% |                          — |                3.0/7.2/344.5 |               58.8 / 2.9 |
|  1,000 |      10 |               3 |      95% |                          — |                6.1/9.1/341.8 |               58.7 / 2.9 |
| 10,000 |       1 |              60 |       0% |          347.9/359.9/379.5 |            347.9/359.9/379.5 |                2.9 / 2.9 |
| 10,000 |       5 |               3 |      95% |                          — |                2.3/6.0/346.2 |               58.5 / 2.9 |
| 10,000 |      10 |               3 |      95% |                          — |                4.1/8.7/357.0 |               56.7 / 2.8 |
| 50,000 |       1 |              60 |       0% |          355.2/396.8/585.0 |            355.2/396.8/585.0 |                2.8 / 2.8 |
| 50,000 |       5 |               3 |      95% |                          — |                2.1/9.6/352.4 |               57.1 / 2.9 |
| 50,000 |      10 |               3 |      95% |                          — |               4.0/11.5/361.8 |               55.7 / 2.8 |

## PostgreSQL

Time columns show median and maximum execution time in ms across five warm replays. With five samples, nearest-rank p95 and p99 both equal the maximum. All listed last replays had zero shared blocks read from outside PostgreSQL's buffer cache.

| Statement          | 1,000 p50/max | 10,000 p50/max | 50,000 p50/max | Shared hits at 50,000 | Plan at 50,000                                                                                                                                      |
| ------------------ | ------------: | -------------: | -------------: | --------------------: | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| Games first        |   0.115/0.166 |    1.170/1.469 |    5.703/6.854 |                 1,316 | Game Seq Scan and top-N heapsort with 40,000 rows removed by filter                                                                                 |
| Games cursor       |   0.118/0.128 |    1.175/1.437 |    6.163/6.755 |                 1,316 | Game Seq Scan and top-N heapsort with 40,020 rows removed by filter                                                                                 |
| Training queue     |   0.909/1.084 |   9.305/10.155 |  38.808/41.424 |                 2,079 | Parallel puzzle scan, review hash join, Gather Merge and indexed related-row lookups. External merge sort used 248 temp blocks read and 423 written |
| Training progress  |   0.706/0.865 |    7.363/7.750 |  41.274/41.371 |                 6,060 | Sequential scans and hash joins across the inventory with separate attempt and hint aggregates                                                      |
| Generation status  |   0.010/0.011 |    0.010/0.019 |    0.011/0.020 |                     4 | Index Scan on `BackgroundOperation_pkey` with one result row                                                                                        |
| Operations ready   |   0.014/0.025 |    0.029/0.031 |    0.010/0.023 |                     2 | Index Scan on `BackgroundOperation_status_leaseUntil_idx` with 0 result rows and an empty sort                                                      |
| Operations expired |   0.009/0.017 |    0.016/0.020 |    0.008/0.011 |                     2 | Index Scan on `BackgroundOperation_status_leaseUntil_idx` with 0 result rows                                                                        |

## Controlled import

Ten fresh imports persisted 200 games, with 20 games per call and zero errors. REST latency was **24.3/36.7/36.7 ms** p50/p95/p99. The driver observed 38.3 imports/s or 765 games/s as the reciprocal of single-import mean time. Each REST response body was 900 bytes. Each import made two fixture calls, one archive index and one month.

## Production Dashboard and Games

Chromium 159.0.8154.6 was driven by Node 24.22.3. All three measured visits per page completed with zero errors and identical counts and sizes. The chosen profile had 10,000 games and 10,000 exercises within the 50,000-game dataset.

| Page      | API requests | Static requests | API body bytes | API transferred bytes | Total transferred bytes |  Ready p50/max |
| --------- | -----------: | --------------: | -------------: | --------------------: | ----------------------: | -------------: |
| Dashboard |          202 |               3 |      6,313,228 |             6,373,828 |               6,892,258 | 1,935/1,940 ms |
| Games     |           13 |               3 |          9,157 |                13,057 |                 531,487 |     193/203 ms |

Dashboard issued 100 games pages, 100 puzzle pages, one learner request and one progress request. Games issued one list request and one analysis-history request for each of the 12 visible rows.

| Production file   | Raw bytes | Offline gzip bytes |
| ----------------- | --------: | -----------------: |
| JavaScript        |   504,490 |            152,272 |
| CSS               |    12,594 |              3,686 |
| HTML entry        |       446 |                282 |
| Total on the page |   517,530 |            156,240 |

The Nginx image also contains its 497-byte error page. Each successful navigation transferred 518,430 browser-reported bytes for HTML, JavaScript and CSS combined.

## Dashboard optimization follow-up

Repeated on 13 December 2026 on the same host and Docker configuration, with
the same synthetic 50,000-game dataset and selected profile (10,000 games and
10,000 exercises). The production browser procedure used one warm-up and three
fresh-context Chromium visits. Only the Dashboard scenario was repeated.

| Metric | Baseline | Follow-up |
| --- | ---: | ---: |
| API requests | 202 | 3 |
| API response body bytes | 6,313,228 | 409 |
| API transferred bytes (including browser-reported headers) | 6,373,828 | 1,309 |
| Ready time p50 / maximum | 1,935 / 1,940 ms | 231 / 240 ms |

The three requests are summary, learner lookup, and training progress. All
measured visits completed without errors. These are local measurements, not
production guarantees. The new summary statement was captured from the API and
replayed with `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)`: after one warm-up,
five samples took 42.170–49.659 ms (median 44.252 ms). The plan used sequential
scans of Game, Puzzle, Mistake, and Analysis with hash joins, 7,232 shared hits,
zero shared reads, and no temporary blocks in the last replay. Training progress
remains a separate query and was not optimized in this task.

To repeat only the browser scenario against a fresh isolated benchmark project:

```sh
export BENCHMARK_PROJECT="chessreplay-bench-dashboard-$(date +%s)-$$"
sh benchmarks/compose.sh up -d --build --wait --wait-timeout 120
sh benchmarks/compose.sh exec -T postgres psql -X -U chessreplay -d chessreplay \
  -v previous=0 -v size=50000 < benchmarks/seed.sql
port=$(sh benchmarks/compose.sh port frontend 8080)
node benchmarks/browser.mjs "http://$port" 50000 dashboard
sh benchmarks/compose.sh down --volumes
```

The last command removes only this uniquely named benchmark project's volumes.
Do not use it with a project containing data you need to keep.

## Games optimization follow-up

The same 50,000-game fixture and selected profile were used for the production
Games page with 12 rows, one warm-up, and three fresh-context Chromium 159
visits. All visits completed without errors.

| Metric | Baseline | Follow-up |
| --- | ---: | ---: |
| API requests | 13 | 1 |
| API response body bytes | 9,157 | 4,477 |
| API transferred bytes (including browser-reported headers) | 13,057 | 4,777 |
| Ready time p50 / maximum | 193 / 203 ms | 156 / 216 ms |

The only API request is `GET /games`. It issues one SQL statement for the
page. PostgreSQL applies the player filter, cursor, sort, and limit before
joining the latest analysis and its operation. The plan reads one analysis
per selected row through a backward scan of `Analysis_gameId_createdAt_id_idx`
and uses the existing operation uniqueness index. These are index probes
within the statement. No new indexes were added.

The baseline SQL timings below cover the list query alone. The follow-up
includes analysis status in that statement. Both sets use `limit=20`,
one warm-up, and five timed `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` replays.

| Statement | Baseline p50 / maximum | Follow-up p50 / maximum |
| --- | ---: | ---: |
| Games first page | 5.703 / 6.854 ms | 5.876 / 6.480 ms |
| Games second page | 6.163 / 6.755 ms | 5.726 / 6.584 ms |

At the UI's `limit=12`, the first and second pages took 5.969 / 6.298 ms and
5.623 / 6.361 ms respectively (p50 / maximum). The last replays at both
limits had zero shared reads and used no temporary blocks. The game filter
still scans the Game table and uses a top-N sort. Three browser samples give
a limited estimate of readiness under variable host load.

To repeat the Games browser scenario, use the same isolated setup and
50,000-game seed as in the Dashboard follow-up and pass `games` as the page:

```sh
port=$(sh benchmarks/compose.sh port frontend 8080)
node benchmarks/browser.mjs "http://$port" 50000 games
```

For SQL timings, enable capture in the API container using the same marker
as `benchmarks/lightweight.sh`, request the first and second Games pages,
then run `node /benchmark/plans.mjs api games` in the API container with
`NODE_OPTIONS` unset.

## Background analysis and exercise generation

Times are in ms as p50/max from nine operations per kind. Nearest-rank p95 and p99 both equal the maximum. All operations completed on the first attempt. Generation created nine solve exercises from nine candidates, one exercise per operation.

| Worker phase | Created to BullMQ enqueue | BullMQ enqueue to processing | Created to database start | Database start to completion | BullMQ processing to finish | Jobs/s |   CPU | Sampled peak |
| ------------ | ------------------------: | ---------------------------: | ------------------------: | ---------------------------: | --------------------------: | -----: | ----: | -----------: |
| Analysis     |                   804/829 |                  1,193/2,403 |               1,999/3,148 |                  1,172/1,251 |                 1,175/1,256 |   0.69 | 86.5% |    416.3 MiB |
| Generation   |                   463/514 |                      384/817 |                 848/1,282 |                      384/433 |                     386/435 |   1.82 | 74.7% |    194.9 MiB |

Median time waiting to start was greater than execution time in both phases. The first job in each burst started processing in BullMQ after 1–2 ms there. Later jobs spent longer in BullMQ while the single worker slot was occupied. Registration to enqueue also accounted for hundreds of milliseconds in both phases, consistent with the production 1,000 ms reconcile interval.

## Stockfish

Three complete runs and three cancellations per fixture completed as expected after warm-up. Wall time includes analyzer and UCI startup and shutdown. CPU includes Stockfish user and system time. Median and observed range are shown because each distribution has three samples.

| Fixture | Plies | Complete wall, ms | Stockfish CPU, ms | Stockfish peak RSS, MiB | Mistakes | Cancellation, ms |
| ------- | ----: | ----------------: | ----------------: | ----------------------: | -------: | ---------------: |
| Short   |     7 |  1657 (1654–1699) |     946 (926–951) |                   316.7 |        1 | 67.5 (34.5–70.4) |
| Medium  |    33 |  2193 (2138–2204) |  1404 (1391–1432) |                   316.7 |        2 | 65.1 (64.6–65.1) |
| Long    |    96 |  9676 (9603–9795) |  8587 (8534–8710) |                   316.7 |    65–67 | 66.4 (65.7–68.5) |

## Training SQL follow-up

Only Training Queue and Training Progress were repeated on a fresh isolated
Compose project. The rerun used the original seeded inventory, incremental
scales, page size 20, and HTTP sampling procedure. The comparison uses a
fresh baseline run on the same host rather than comparing across runs from
different tasks.

| Games | Queue HTTP p95 before → after | Progress HTTP p95 before → after |
| ----: | ----------------------------: | --------------------------------: |
| 1,000 | 10.42 → 12.92 ms | 6.42 → 6.21 ms |
| 10,000 | 19.63 → 10.12 ms | 20.56 → 18.97 ms |
| 50,000 | 183.21 → 9.54 ms | 82.04 → 74.21 ms |

HTTP p95 uses 300 requests per cell with ten concurrent clients and no errors.
At 1,000 games, Queue's HTTP p95 increased by 2.50 ms while its SQL median
fell from 0.965 to 0.606 ms. No latency gain is claimed for Progress: its
aggregate and plan shape were unchanged, so the HTTP variation is not an
optimization result.

| 50,000 games | SQL p50 / max before | SQL p50 / max after | Shared hits before → after | Temp blocks read / written before → after |
| --- | ---: | ---: | ---: | ---: |
| Queue | 38.890 / 39.971 ms | 0.286 / 0.435 ms | 2,079 → 444 | 248 / 423 → 0 / 0 |
| Progress | 40.259 / 44.092 ms | 44.141 / 44.666 ms | 6,060 → 6,060 | 0 / 0 → 0 / 0 |

SQL timings use five warm replays of each statement. Buffer counts describe
the last replay, with zero shared reads in all four cases.

The queue now reads due reviews in date and puzzle-ID order, then considers
new puzzles if the due group cannot fill the requested page plus its
lookahead row. Cursor filtering applies within each group. Board and hint
data are fetched after the page is limited, within the same SQL statement.
The 50,000-game plan uses the existing
`PuzzleReview_learnerId_nextReviewAt_puzzleId_idx` and skips the new branch on
the measured first page. It replaces the original parallel scan and external
merge sort with bounded index lookups and an in-memory sort.

Progress keeps its inventory and attempt/hint aggregates. An explicit player
prefilter caused the planner to use more per-row lookups. A covering Puzzle
index reduced buffer hits but gave little execution-time improvement. A
color-split aggregate ran slower with ten concurrent database clients
(107 ms p95 versus 78–87 ms for the original query in the direct SQL probe). These
variants were discarded and the schema has no new indexes.

The first two queue pages (including cursors) and the Progress response on
the 50,000-game fixture matched the baseline. The integration suite separately
checks new, due, scheduled, and mastered review states, as well as eligibility,
hints, and concurrent submissions.

To run just these endpoints and capture their SQL plans, start a new isolated
benchmark project with the Compose command in [Reproduce](#reproduce).
Then run:

```sh
results=$(mktemp -d)
sh benchmarks/training.sh "$results"
```

## Optimization priorities

Estimates cover an implementation, focused correctness checks and a repeat of the relevant benchmark.

1. **Dashboard summary implemented.** The two counts now come from a compact profile summary; see the follow-up measurements above. The Games list now includes the latest analysis status in the page request. See the Games follow-up for browser and SQL measurements.
2. **Training queue optimized.** Due reviews use the existing learner/date index before loading board data. The Progress alternatives did not justify changing its plan or schema. See the Training SQL follow-up for comparative measurements.
3. **Reduce move-check overhead under the single-slot cap, 2–3 days.** Measure Python startup within the successful 355 ms median path and prototype reusing a bounded legality-check process if startup accounts for a meaningful share. Verify move outcomes, failure recovery and capacity behavior. The current path completes about 2.8 checks/s and rejects 95% of requests at five and ten concurrent clients in the benchmark.
4. **Reduce durable registration-to-dispatch delay, 1–2 days.** Prototype a dispatch wake-up when a new operation is registered, with periodic reconciliation covering missed wake-ups. Median registration-to-enqueue time was 804 ms for analysis and 463 ms for generation. Recheck idle query rates and recovery as well as dispatch latency.

## Limitations

- This is a warm local baseline on one ARM64 Docker VM. CPU scheduling, filesystem cache and concurrent host workloads can change the results. PostgreSQL replays add EXPLAIN instrumentation overhead. The background poll plans characterize the idle case over retained history.
- The synthetic catalog uses one analysis and puzzle per game, simple profiles and no hint history. Details responses contain a short PGN and one mistake. Read callers share one selected account and repeatedly hit the same resources. The dataset sizes describe inventory and history, so they do not model independent learner traffic.
- Five SQL replays, ten imports, nine operations per worker phase, and three browser or engine samples per case yield weak tail estimates. With ten imports nearest-rank p95 and p99 equal the maximum. Under move-check contention the successful sample in each cell is too small for a useful latency distribution.
- The import mock omits network, TLS and provider throttling. Burst throughput from three-job batches characterizes work at the existing slot limit. It does not estimate sustained background capacity. Worker CPU and sampled memory include the lightweight measurement driver and shared container cache.
- Stockfish timings depend on the position mix and engine settings. The long PGN is synthetic. Cancellation starts when the first UCI search command is observed and includes UCI shutdown and CLI exit. The fixtures share the standard opening position, so cancellations measure early search interruption. Analyzer-process memory is outside the Stockfish RSS figures.
- Browser timings describe fresh contexts over loopback. Reported transfer sizes use Chromium Resource Timing. Offline gzip estimates describe a compressed bundle size, while the transfer measurements describe the shipped Nginx configuration.
