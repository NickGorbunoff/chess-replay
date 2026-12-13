#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
compose() { sh "$root/benchmarks/compose.sh" "$@"; }

git -C "$root" rev-parse HEAD
if command -v sw_vers >/dev/null 2>&1; then
  sw_vers
  sysctl -n machdep.cpu.brand_string hw.ncpu hw.memsize
else
  uname -srmo
  lscpu
  head -n 1 /proc/meminfo
fi
docker version --format '{{.Client.Version}} / {{.Server.Version}}'
docker compose version
node --version
docker info --format '{{.OperatingSystem}} | {{.Architecture}} | {{.KernelVersion}} | {{.NCPU}} CPUs | {{.MemTotal}} bytes'
compose images
compose exec -T postgres psql -XAt -U chessreplay -d chessreplay -c 'SELECT version()'
compose exec -T redis redis-server --version
compose exec -T frontend nginx -v 2>&1
compose exec -T api env -u NODE_OPTIONS node -p 'process.version'
compose exec -T worker /opt/analyzer/bin/python -c 'import chess,sys; print(sys.version); print("chess", chess.__version__)'
compose exec -T worker sh -c 'printf "uci\nquit\n" | stockfish | sed -n "/^id name/p"'
compose exec -T worker sha256sum /usr/local/bin/stockfish
compose exec -T worker sh -c 'env | sort | sed -n "/^ANALYZER_/p; /^.*WORKER_CONCURRENCY=/p; /^GENERATION_TIMEOUT_MS=/p; /^JOB_RECONCILE_MS=/p"'
