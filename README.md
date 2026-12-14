# ChessReplay

ChessReplay turns mistakes from a player's completed Chess.com games into
personalized chess exercises. It imports games, analyzes them with Stockfish,
and supports review and spaced repetition through an interactive board.

## Features

- Import recent standard rapid, blitz, and bullet games from Chess.com.
- Analyze games by player or side and inspect mistakes and engine variations.
- Generate exercises from saved analysis, accepting multiple verified strong
  moves or offering a review when the evidence is inconclusive.
- Practice on an interactive board, track attempts, and schedule reviews.
- Request progressive hints and deterministic explanations based on saved facts.

## Screenshots

The screens below show the application with synthetic demo data.

**Dashboard**

![Dashboard with player library and training progress](docs/screenshots/dashboard.png)

**Game analysis**

![Game analysis showing a selected mistake](docs/screenshots/game-analysis.png)

**Training**

![Scheduled training with a chess puzzle](docs/screenshots/training.png)

## Quick start

Install Docker Desktop, or Docker Engine with BuildKit and the Compose plugin.
From the repository root:

```sh
docker compose up -d --build --wait
```

Open [http://localhost:8080](http://localhost:8080). The default setup needs no
`.env` file. Migrations run automatically before the API and worker start.
The first build downloads the required images and dependencies.

```sh
# View service status and logs
docker compose ps -a
docker compose logs -f

# Stop the application; named data volumes are retained
docker compose down
```

Set `APP_PORT` to change the loopback browser port. See
[development and operations](docs/development.md) for host development,
configuration, migrations, troubleshooting, and data persistence.

## Architecture

```mermaid
flowchart LR
  Browser[React in browser] -->|HTTP| Nginx[Nginx]
  Nginx -->|API proxy| API[NestJS API]
  API -->|HTTPS| ChessCom[Chess.com API]
  API --> DB[(PostgreSQL)]
  API -->|subprocess| PythonAPI[Python]
  Worker[NestJS worker] <--> Redis[(Redis / BullMQ)]
  Worker --> DB
  Worker -->|subprocess| Python[Python]
  Python -->|UCI| Stockfish[Stockfish]
```

The browser receives static assets from Nginx. The API registers durable work;
the separate worker processes it using PostgreSQL and Redis. Python also
supports direct API move verification. See the [detailed architecture](docs/architecture.md).

## Technology stack

- **Frontend:** React, TypeScript, Vite, React Router, chess.js, Nginx.
- **Backend:** Node.js 24 LTS, NestJS, TypeScript, Prisma, PostgreSQL.
- **Background processing:** Redis and BullMQ.
- **Chess analysis:** Python 3.14, python-chess, Stockfish.
- **Tooling:** Docker Compose, GitHub Actions, ESLint, Prettier, pytest,
  Vitest, and Playwright.

## Engineering highlights

- A modular monolith separates the API, worker, persistence, and analyzer
  responsibilities without introducing service-to-service HTTP calls.
- Database constraints and idempotent operations protect repeated imports,
  training attempts, and background delivery.
- Transactional writes keep analysis results and training progress consistent;
  leases and reconciliation support recovery after worker or Redis failures.
- Strict TypeScript, validated external boundaries, and automated unit,
  integration, browser, and real-engine tests support changes.

## Documentation

- [Architecture and data flow](docs/architecture.md)
- [Development and operations](docs/development.md)
- [REST API contracts](docs/api.md)
- [Chess analysis and engine contract](docs/analysis.md)
- [Training, hints, and explanations](docs/training.md)
- [Background jobs and recovery](docs/background-processing.md)
- [Testing and CI](docs/testing.md)
- [Local performance baseline](docs/performance.md)
- [Security and distribution](docs/security.md)
- [Changelog](CHANGELOG.md)

## Running checks

Use the [testing guide](docs/testing.md) for backend, frontend, Python,
integration, and browser checks. Tests use isolated PostgreSQL and Redis
resources; they do not target the development database.

## License and acknowledgements

ChessReplay is a non-commercial portfolio and learning project, licensed under
[GNU GPL v3 only](LICENSE). GPLv3 permits commercial reuse under its terms.
Third-party components and chess piece artwork have their own licenses and
attributions, listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).

ChessReplay is an independent project and is not affiliated with or endorsed by Chess.com.

## Known limitations

The default deployment is intended for localhost. Authentication and
account ownership verification are not implemented; learner IDs are not
credentials. Analysis can be CPU-intensive, and time-limited Stockfish searches
may vary across machines. Review the [security notes](docs/security.md) before
considering any deployment or image distribution.
