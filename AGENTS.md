# ChessReplay development conventions

- Keep a backend-first modular monolith. Organize features by capability and keep HTTP handlers, use cases, and external I/O responsibilities clear.
- Use strict TypeScript and Nest dependency injection. Introduce shared abstractions when concrete callers need them.
- Validate request, configuration, and provider data at their boundaries. Keep credentials in environment variables and omit them from logs, responses, fixtures, and commits.
- Handle or rethrow errors in every JavaScript or TypeScript `catch`. A comment or an empty statement is not error handling.
- Use PostgreSQL constraints for data invariants. Commit reviewable Prisma migrations with future schema changes. Keep generated clients out of source control.
- Use deterministic fixtures or stubs for external services. Test HTTP contracts at the HTTP boundary and verify database behavior against PostgreSQL when it matters.
- Use Node.js 24 LTS and npm. Update the lockfile with dependency changes. See the README for verification commands.

## Python analysis

- Use Python 3.14 in an isolated `analysis/.venv`. Keep dependencies and tool configuration in `analysis/pyproject.toml` and update the constraints file when changing dependencies.
- Keep the analyzer CLI independent of NestJS and PostgreSQL. Use type hints and dataclasses for analysis results. Keep stdout reserved for versioned JSON and send diagnostics to stderr.
- Run Ruff, mypy, and pytest from `analysis/`. Keep unit tests independent of Stockfish and mark real-engine tests with `integration`.

## React frontend

- Keep the Vite app in `frontend/` with its own npm lockfile. Use Node.js 24 and run `npm ci` there.
- Put page state in `src/features/`, shared navigation and player selection in `src/app/`, chess logic in `src/chess/`, and typed fetch and response validation in `src/api/`. Use React Router for routes, react-chessboard for rendering, and chess.js for PGN/FEN and local legality.
- Keep the browser API URL same-origin through Vite's development proxy or the production reverse proxy. See the README for `VITE_API_BASE_URL`, `API_PROXY_TARGET`, local startup, build, and tablet access. Treat every `VITE_*` value as public.
- Keep training queues and attempt responses free of solutions and let the API decide correctness. Return hint content only on explicit request after recording assistance or verifying a completed attempt. Abort stale reads, guard simultaneous posts, and keep public player selection and session counts distinct from accounts and persistent progress.
- Run lint, formatting, TypeScript, Vitest, production build, and Playwright from `frontend/` using the README commands. Mock HTTP in automated frontend tests and use an isolated database for real-data smoke tests.

## AI-assisted development

- Keep changes within the currently approved task. Ask before proceeding to the next milestone or taking destructive actions.
- Read relevant project code before editing. Preserve existing behavior and avoid speculative dependencies, infrastructure, and refactors.
- Run the relevant checks, report results and gaps, and explain decisions that affect correctness or maintainability.

## Approved product decisions

- The first import milestone will save one eligible game. The MVP will import up to 20 recent completed standard chess games in rapid, blitz, and bullet.
- Prefer Chess.com's game UUID. Document the fallback for missing UUIDs when implementing source identity and enforce uniqueness in PostgreSQL.
- Preserve original PGN and relevant source metadata. Keep Game independent of Learner and training progress.
- Distinguish an exhausted search with no eligible game from upstream errors and incomplete scans.
- Redis, BullMQ, Stockfish, authentication, and frontend work are outside the first import milestone.
