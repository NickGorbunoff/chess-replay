#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
compose() { sh "$root/benchmarks/compose.sh" "$@"; }
results=${1:?Pass the output directory from the lightweight scenarios}

sh "$root/benchmarks/environment.sh" > "$results/environment.txt"
port=$(compose port frontend 8080)
node "$root/benchmarks/browser.mjs" "http://$port" 50000 > "$results/browser.jsonl"
mkdir -p "$results/web-root"
compose exec -T frontend tar -C /usr/share/nginx/html -cf - . | tar -xf - -C "$results/web-root"
node "$root/benchmarks/bundle.mjs" "$results/web-root" > "$results/bundle.jsonl"
compose exec -T api env -u NODE_OPTIONS node /benchmark/import.mjs > "$results/import.jsonl"
compose exec -T worker env -u NODE_OPTIONS node /benchmark/background.mjs > "$results/background.jsonl"
compose exec -T worker /opt/analyzer/bin/python /benchmark/engine.py run > "$results/engine.jsonl"
