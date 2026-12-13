# Testing and quality checks

### Docker smoke checks and bundled notices

Run `sh scripts/docker-smoke.sh` for a fresh Compose project, isolated volumes,
and a dynamically assigned loopback port. It checks migrations, SPA fallback,
API readiness through Nginx, non-root runtime processes, and the actual Python
and Stockfish installations. GitHub Actions runs this check on native Linux
AMD64 and ARM64 runners. The local verification used native ARM64 and explicit
AMD64 emulation under Docker Desktop on Apple Silicon. Native AMD64 execution
has not been verified locally.

## Checks

```sh
docker compose config --quiet
npm ci
npm run prisma:validate
npm run lint
npm run format:check
npm run typecheck
npm test
```

Use `npm run lint:fix` for ESLint fixes and `npm run format` to apply
Prettier to backend TypeScript, JavaScript tests, and selected project configs.
The lint and type-check scripts generate the Prisma client on a clean checkout.
`npm run typecheck` checks the backend without emitting application JavaScript.
`npm test` generates Prisma, compiles TypeScript, and runs the unit tests, including
the lint configuration test. CI runs lint and formatting in `checks` and uses
the test build to check TypeScript and generate Prisma once.

The backend uses type-aware ESLint for TypeScript and syntax-level rules for
JavaScript tests. Type-only imports must preserve class tokens for NestJS
injection and decorator metadata. The generated Prisma client and historical
migrations are excluded from formatting and linting. TypeScript checks indexed
access and distinguishes omitted optional fields from explicit `undefined`.
`strict` already enables `noImplicitAny`, `strictNullChecks`, and
`useUnknownInCatchVariables`.

The linter detects common unsafe type and Promise operations, unused code, and
empty blocks, including catches and block-bodied rejection callbacks that only
contain comments. Review must still confirm that recovery is meaningful, causes
are preserved, and errors are reported once without sensitive data.
See [worker verification](#reproduce-the-ci-checks-locally) for Python, real
Stockfish, and PostgreSQL/Redis checks, and [frontend verification](#build-and-test)
for the browser and frontend checks.

### PostgreSQL and Redis integration tests

```sh
npm ci
npm run test:integration
```

The npm command starts the dedicated `postgres-test` and `redis-test` Compose services, waits for readiness, builds the API and worker, and runs the tests. These services can run alongside local development.

- `TEST_DATABASE_URL` is required. Copy its value from `.env.example` into your existing `.env` or export it in your shell before running the command. The Compose maintenance connection is `postgresql://chessreplay_test:chessreplay_test@127.0.0.1:55432/chessreplay_test_admin`. A shell value takes precedence over `.env`.
- Before connecting, the tests require the test host and port, test role, and maintenance database shown above. Each run creates a uniquely named `chessreplay_test_<id>` database on that instance, points Prisma migrations and the Nest test app at it, and drops only that database on teardown.
- Set `TEST_REDIS_URL=redis://127.0.0.1:56379`. Tests use a unique queue prefix and remove only those queues at teardown.
- `DATABASE_URL` remains the app's connection setting. The test process replaces it with the temporary database URL before running migrations or initializing Nest.

To stop only the test service:

```sh
docker compose stop postgres-test redis-test
```

### Reproduce the CI checks locally

Use Node.js 24, Python 3.14, and Stockfish 19. CI uses the Linux x86-64 binary from [the official Stockfish 19 release](https://github.com/official-stockfish/Stockfish/releases/tag/sf_19) and verifies its SHA-256 before extracting it. On macOS, use the macOS binary or the Homebrew installation above and confirm the version.

From the project root in Bash:

```sh
set -euo pipefail
npm ci
npm run prisma:validate
npm test

export STOCKFISH_PATH="${STOCKFISH_PATH:-$(command -v stockfish)}"
"$STOCKFISH_PATH" --version | grep -E '^Stockfish 19([[:space:]]|$)'
(
  cd analysis
  python3.14 -m venv .venv
  .venv/bin/python -m pip install -c constraints.txt -e '.[dev]'
  .venv/bin/ruff check .
  .venv/bin/ruff format --check .
  .venv/bin/mypy
  .venv/bin/pytest -m 'not integration'
  .venv/bin/pytest -m integration
)

docker compose up -d --wait postgres-test redis-test
export TEST_REDIS_URL=redis://127.0.0.1:56379
export TEST_DATABASE_URL=postgresql://chessreplay_test:chessreplay_test@127.0.0.1:55432/chessreplay_test_admin
export RUN_REAL_ANALYZER=1 ANALYZER_DIRECTORY="$PWD/analysis" ANALYZER_PYTHON="$PWD/analysis/.venv/bin/python"
report=$(mktemp)
node --test --test-reporter=tap test/games.integration.test.js | tee "$report"
grep -Eq '^ok [0-9]+ - real Python and Stockfish analysis through REST$' "$report"
```

The integration run verifies clean migrations, dispatch after a Redis outage, competing workers, retries, stalled deliveries, graceful shutdown, and the real REST worker. The last check requires the named smoke test to pass. Skipping it fails the CI step.

### Build and test

```sh
cd frontend
npm ci
npm run lint
npm run format:check
npm run typecheck
npm test
npm run build
npx playwright install chromium
npm run test:e2e
```

Playwright owns port `4179` on loopback and uses the test-only
`/playwright-api` prefix. Its Vite server has no API upstream. Browser routing
rejects unmocked API and external requests, so a running development server is
never reused for these tests.

Vitest and React Testing Library exercise the UI against mocked HTTP responses.
Playwright checks the same flow in desktop Chromium, an emulated 820 × 1180 touch
tablet, and a mobile viewport, including dragging and tapping the board. GitHub Actions runs these checks
alongside the existing backend CI. Keep the existing backend verification commands
in [Reproduce the CI checks locally](#reproduce-the-ci-checks-locally).

Run `npm run preview` to preview the built app at `http://127.0.0.1:4173` with the same
proxy. For production, serve `frontend/dist` with an SPA fallback to `index.html`.
Route the configured API prefix to Nest before applying the fallback and strip the
prefix when forwarding.

### Explanation evaluation

The reusable corpus in `analysis/tests/fixtures/explanation-positions.json`
covers mate, material loss, fork-like and pin positions, defense, both sides,
promotion, en passant, and insufficient or corrupt continuations. From the
repository root:

```sh
(cd analysis && .venv/bin/pytest -q tests/test_move_facts.py)
npm test
npm run test:integration
```

Automated checks verify UCI and SAN, move legality, material changes, score
perspective, hint disclosure, and the assistance transitions. For human
review, read the explanation alongside the board, then judge clarity,
educational value, and whether every claim follows from the reported facts.
