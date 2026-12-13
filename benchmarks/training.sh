#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
compose() { sh "$root/benchmarks/compose.sh" "$@"; }
results=${1:?Pass a fresh output directory outside the repository}
previous=0
for size in 1000 10000 50000; do
  count=$(compose exec -T postgres psql -XAt -U chessreplay -d chessreplay \
    -c 'SELECT count(*) FROM "Game"')
  if [ "$count" != "$previous" ]; then
    echo "Expected $previous games in the benchmark database, got $count" >&2
    exit 1
  fi
  compose exec -T postgres psql -X -U chessreplay -d chessreplay \
    -v previous="$previous" -v size="$size" < "$root/benchmarks/seed.sql" > "$results/seed-$size.log"

  compose exec -T api touch /tmp/benchmark-capture
  sleep 1
  compose exec -T api env -u NODE_OPTIONS node /benchmark/api.mjs "$size" discover training
  compose exec -T api unlink /tmp/benchmark-capture
  compose exec -T api env -u NODE_OPTIONS node /benchmark/plans.mjs api training > "$results/plans-$size.jsonl"
  compose exec -T api env -u NODE_OPTIONS node /benchmark/api.mjs "$size" measure training > "$results/api-$size.jsonl"
  previous=$size
done
