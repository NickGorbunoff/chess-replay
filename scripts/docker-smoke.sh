#!/bin/sh
set -eu

root=$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)
project=chessreplay-smoke-$(date +%s)-$$

compose() {
  APP_PORT=0 COMPOSE_PROFILES='' COMPOSE_PROJECT_NAME="$project" \
    CONTAINER_DATABASE_URL=postgresql://chessreplay:chessreplay@postgres:5432/chessreplay \
    CONTAINER_POSTGRES_PASSWORD=chessreplay CONTAINER_REDIS_URL=redis://redis:6379 \
    docker compose --env-file /dev/null \
    --project-name "$project" --project-directory "$root" -f "$root/compose.yaml" "$@"
}

cleanup() {
  status=$?
  if [ "$status" -ne 0 ]; then
    compose ps -a >&2 || true
    compose logs --no-color --tail=80 >&2 || true
  fi
  # The generated project name scopes this removal to smoke-test resources.
  compose down --volumes --rmi local || status=1
  if docker image inspect "chessreplay-app:$project" >/dev/null 2>&1; then
    docker image rm "chessreplay-app:$project" || status=1
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

started=$(date +%s)
compose config --quiet
compose up -d --build --wait --wait-timeout 120
printf 'Build and startup took %s seconds\n' "$(($(date +%s) - started))"

migration=$(compose ps -a -q migrate)
test "$(docker inspect --format '{{.State.Status}}:{{.State.ExitCode}}' "$migration")" = exited:0
compose exec -T frontend wget -qO- http://127.0.0.1:8080/training/history | grep -q '<title>ChessReplay</title>'
compose exec -T frontend wget -qO- http://127.0.0.1:8080/api/health | grep -q '"database":"up"'
compose exec -T frontend sh -ec 'test "$(id -u)" != 0 && test -w /var/cache/nginx && test -w /tmp && test -s /tmp/nginx.pid'
compose exec -T api node -e 'if (process.getuid() === 0 || process.versions.node.split(".")[0] !== "24") process.exit(1)'
compose exec -T worker node -e 'if (process.getuid() === 0) process.exit(1)'
compose exec -T worker /opt/analyzer/bin/python -I -c 'import chess, chessreplay_analysis.cli, sys; assert sys.version_info[:2] == (3, 14); print("python-chess", chess.__version__)'
engine=$(compose exec -T worker sh -ec 'printf "uci\nquit\n" | stockfish')
printf '%s\n' "$engine" | grep '^id name Stockfish 19'
printf '%s\n' "$engine" | grep -qx uciok
compose exec -T worker test -s /usr/local/share/doc/stockfish/Copying.txt
compose exec -T worker /opt/analyzer/bin/python -I -c 'from importlib.metadata import distribution; d = distribution("chess"); assert any(f.name == "LICENSE.txt" for f in (d.files or ()))'

api_image=$(docker inspect --format '{{.Image}}' "$(compose ps -q api)")
worker_image=$(docker inspect --format '{{.Image}}' "$(compose ps -q worker)")
test "$api_image" = "$worker_image"

for service in api worker postgres redis; do
  container=$(compose ps -q "$service")
  test -n "$container"
  test "$(docker inspect --format '{{len .HostConfig.PortBindings}}' "$container")" = 0
done
compose port frontend 8080
for service in api migrate frontend; do
  container=$(compose ps -a -q "$service")
  image=$(docker inspect --format '{{.Image}}' "$container")
  if [ -n "${EXPECTED_ARCH:-}" ]; then
    test "$(docker image inspect --format '{{.Architecture}}' "$image")" = "$EXPECTED_ARCH"
  fi
  printf '%s: ' "$service"
  docker image inspect --format '{{.Os}}/{{.Architecture}}, {{.Size}} bytes' "$image"
done
