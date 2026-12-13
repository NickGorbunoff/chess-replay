#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
compose() { sh "$root/benchmarks/compose.sh" "$@"; }
results=${1:?Pass a fresh output directory outside the repository}
previous=0
for size in 1000 10000 50000; do
  count=$(compose exec -T postgres psql -XAt -U chessreplay -d chessreplay \
    -c 'SELECT count(*) FROM "Game"')
  if [ "$count" = "$previous" ]; then
    compose exec -T postgres psql -X -U chessreplay -d chessreplay \
      -v previous="$previous" -v size="$size" < "$root/benchmarks/seed.sql" > "$results/seed-$size.log"
  elif [ "$count" != "$size" ]; then
    echo "Expected $previous or $size rows, got $count" >&2
    exit 1
  fi
  for component in api worker; do
    compose exec -T "$component" touch /tmp/benchmark-capture
  done
  sleep 1
  compose exec -T api env -u NODE_OPTIONS node /benchmark/api.mjs "$size" discover
  sleep 1
  for component in api worker; do
    compose exec -T "$component" unlink /tmp/benchmark-capture
  done
  for component in api worker; do
    compose exec -T "$component" cat /tmp/benchmark-sql.jsonl > "$results/sql-$component-$size.jsonl"
    compose exec -T "$component" env -u NODE_OPTIONS node /benchmark/plans.mjs "$component" > "$results/plans-$component-$size.jsonl"
  done
  compose exec -T api env -u NODE_OPTIONS node /benchmark/api.mjs "$size" > "$results/api-$size.jsonl"
  previous=$size
done
