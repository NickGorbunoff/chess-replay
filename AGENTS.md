# ChessReplay engineering standards

## Repository architecture

- Keep one backend-first modular monolith with separate NestJS API and worker entry points. PostgreSQL and Prisma own durable state. Redis and BullMQ deliver background jobs.
- Keep the Python 3.14 analyzer independent of NestJS and PostgreSQL. Stockfish remains authoritative. The deterministic explanation provider uses saved engine evidence and verified move facts.
- Keep the React/Vite app and its npm lockfile in `frontend/`. Put app navigation and player selection in `src/app/`, page state in `src/features/`, chess helpers in `src/chess/`, and validated HTTP contracts in `src/api/`.
- Use Docker Compose for the full application and isolated test services. Keep the frontend API same-origin in development and in the Nginx image.

## Mandatory coding standards

- Prefer simple, readable changes within the existing module boundaries. Use Node.js 24 LTS and npm with committed lockfiles.
- Use strict TypeScript. Avoid explicit `any`, unsafe narrowing casts, and non-null assertions. Treat untrusted values as `unknown` and validate them with runtime checks. Preserve runtime imports needed for NestJS injection and decorators.
- Await or explicitly handle asynchronous work. Keep promises accounted for across callbacks, abort signals, and shutdown. A comment or empty handler is never error handling.
- Recover explicitly, propagate, or log useful context once. Preserve the original cause when wrapping failures. Remove unused imports and dead code. Never bypass linting, type checking, or tests to make checks pass.

## Architecture and reliability

- Keep controllers thin, use cases independent of HTTP, and Prisma queries in persistence code. Use database constraints for invariants and commit reviewable migrations. Keep the generated client out of Git.
- Keep external requests and expensive analysis outside database transactions. Assume job delivery can repeat. Preserve idempotency, transactional consistency, worker recovery, and graceful cleanup of child processes, streams, and connections.
- Preserve original PGN and the documented Chess.com game identity. Keep games independent of learners. Treat ambiguity in saved engine evidence as a reason to show a review exercise or qualify an explanation.
- Keep answers out of training queue and attempt responses. Return hints only after recording assistance or verifying an attempt. In the frontend, abort stale reads and guard simultaneous submissions.

## Security

- Validate configuration, HTTP input, provider responses, job payloads, and subprocess output at their boundaries. Reserve Python stdout for versioned JSON and use stderr for diagnostics.
- Keep secrets out of Git, logs, responses, and fixtures. Preserve resource limits and loopback-only infrastructure defaults. Treat all `VITE_*` values as public and Chess.com usernames as public profile selection.

## Testing

- Cover new behavior, bugs, failures, and concurrency as applicable. Use deterministic fixtures and mocked external HTTP. Preserve real PostgreSQL and Redis integration tests with isolated test resources. Automated tests must never write to the development database.
- Use Python 3.14 in `analysis/.venv` and keep dependencies pinned by `analysis/constraints.txt`. Mark real-engine pytest cases with `integration`. Keep frontend tests independent of live HTTP.
- Run the applicable commands in [testing documentation](docs/testing.md#checks). For backend changes, start with `npm run lint`, `npm run format:check`, `npm run typecheck`, and `npm test`. Run integration tests for persistence or background behavior. Report skipped or blocked checks explicitly.

## Agent workflow

- Read applicable instructions, code, tests, and contracts before editing. Stay within the approved task and avoid speculative abstractions or dependencies.
- Explain significant decisions and report unresolved issues. Ask before starting the next task or making destructive changes.
- Never push directly to `main`. Get explicit approval before committing, pushing, merging, creating releases, or modifying repository protection or required checks.
