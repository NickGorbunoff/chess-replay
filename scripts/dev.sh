#!/bin/sh
set -eu

tsc --watch --noEmitOnError --preserveWatchOutput &
compiler_pid=$!
node --watch --env-file-if-exists=.env dist/main.js &
api_pid=$!

cleanup() {
  for pid in "$compiler_pid" "$api_pid"; do
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || continue
    fi
    wait "$pid" 2>/dev/null || continue
  done
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
wait "$api_pid"
