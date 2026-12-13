#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
case "${BENCHMARK_PROJECT:-}" in
  chessreplay-bench-?*) ;;
  *) echo 'Set BENCHMARK_PROJECT to a unique chessreplay-bench-* name' >&2; exit 2 ;;
esac
export APP_PORT=0 COMPOSE_PROFILES='' COMPOSE_PROJECT_NAME="$BENCHMARK_PROJECT"
export CONTAINER_DATABASE_URL=postgresql://chessreplay:chessreplay@postgres:5432/chessreplay
export CONTAINER_POSTGRES_PASSWORD=chessreplay CONTAINER_REDIS_URL=redis://redis:6379
export QUEUE_PREFIX=chessreplay-benchmark ANALYZER_REVISION=0.1.0 ANALYZER_CONCURRENCY=1
export ANALYSIS_WORKER_CONCURRENCY=1 GENERATION_WORKER_CONCURRENCY=1 JOB_RECONCILE_MS=1000
export ANALYZER_TIMEOUT_MS=90000 GENERATION_TIMEOUT_MS=60000
export ANALYZER_STDOUT_BYTES=1048576 ANALYZER_STDERR_BYTES=65536
export JOB_MAX_ATTEMPTS=3 JOB_BACKOFF_MS=2000 WORKER_SHUTDOWN_MS=15000
export CHESSCOM_USER_AGENT=ChessReplayBenchmark/0.1
export CONTAINER_ANALYZER_DIRECTORY=/app CONTAINER_ANALYZER_PYTHON=/opt/analyzer/bin/python
export CONTAINER_STOCKFISH_PATH=/usr/local/bin/stockfish
exec docker compose --env-file /dev/null --project-directory "$root" \
  -f "$root/compose.yaml" -f "$root/benchmarks/compose.yaml" "$@"
