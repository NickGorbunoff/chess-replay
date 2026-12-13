# Development and operations

## Run with Docker

Install Docker Desktop or Docker Engine with BuildKit and the Compose plugin.
Run from the repository root:

```sh
docker compose up -d --build --wait
```

Open [http://localhost:8080](http://localhost:8080). The default stack publishes
only Nginx on loopback. Nginx serves the Vite production build, falls back to
`index.html` for client routes, and strips `/api` when proxying to Nest. Set
`APP_PORT` in the shell or an optional `.env` file to change the browser port.
The fresh-clone defaults work without an `.env` file.

| Operation | Docker command | Optional npm equivalent |
| --- | --- | --- |
| Start | `docker compose up -d --build --wait` | `npm run app:up` |
| Stop | `docker compose down` | `npm run app:down` |
| Restart | `docker compose down && docker compose up -d --wait` | `npm run app:restart` |
| Follow logs | `docker compose logs -f` | `npm run app:logs` |
| Show status | `docker compose ps -a` | `npm run app:status` |
| Build images | `docker compose build` | `npm run app:build` |

PostgreSQL and Redis keep the named `postgres-data` and `redis-data` volumes.
Normal shutdown and restart preserve games, analyses, exercises, training,
hint history, and pending operations. Redis keeps its AOF and uses
`noeviction`. Keep the same Compose project name to reuse those volumes.

PostgreSQL readiness triggers the one-shot `prisma migrate deploy` service.
API and worker startup require that migration to exit successfully. The worker
also waits for Redis. An exited `migrate` container with status 0 is expected.
If startup fails, run `docker compose ps -a` and inspect
`docker compose logs migrate api worker frontend`. Fix migration or connection
errors and rerun startup. Migrations do not reset existing data.

API and worker use the same non-root runtime image with Node.js 24,
Python 3.14 and Stockfish 19. The worker retains its normal shutdown deadline and
has a 330-second Compose stop allowance for the longest supported drain period
and cleanup. The migration image includes the locked Prisma CLI. The frontend
image contains Nginx and the static build. Docker selects the native platform
unless explicitly overridden. The build selects and verifies the official
universal Stockfish binary for Linux ARM64 or AMD64.

The host API listens on `127.0.0.1` by default. Set `API_BIND_ADDRESS` to an
explicit IPv4 or IPv6 address to override it. The API container binds to
`0.0.0.0` on the Compose network and has no published port.

Host `DATABASE_URL` and `REDIS_URL` apply to host commands. Containers use
`CONTAINER_DATABASE_URL` and `CONTAINER_REDIS_URL` with Docker DNS defaults
(`postgres` and `redis`). The bundled PostgreSQL password is a local demo
default. For a different password, set `CONTAINER_POSTGRES_PASSWORD` and the
matching `CONTAINER_DATABASE_URL` together, with URL encoding where required.
PostgreSQL applies the initialization password only to a new volume. The
existing analyzer and worker controls in `.env.example` apply to both modes.
Use `CONTAINER_ANALYZER_DIRECTORY`, `CONTAINER_ANALYZER_PYTHON`, and
`CONTAINER_STOCKFISH_PATH` for paths inside the image. No host paths are mounted
by default. The browser build uses a public fixed `/api` prefix.

### Local setup with host tools

Stop the full stack before switching to host development. Install Node.js 24
LTS (or run `nvm install` and `nvm use`) and follow the
[Python and Stockfish setup](analysis.md#install-python-and-stockfish). Then run:

```sh
test -f .env || cp .env.example .env
npm ci
npm --prefix frontend ci
docker compose -f compose.yaml -f compose.dev.yaml up -d --wait postgres redis
npx prisma migrate deploy
npm run dev
```

Wait for the API build, then run `npm run dev:worker` and
`npm --prefix frontend run dev` in their own terminals. Use
[http://127.0.0.1:5173](http://127.0.0.1:5173) for Vite,
`curl --fail-with-body http://127.0.0.1:3000/health` for the API, and host IDE
run configurations for debugging. TypeScript rebuilds on save and Node restarts
the API and worker on successful builds. Vite applies frontend changes without
a rebuild of the Docker images. Restart after analyzer environment or Prisma
schema changes and apply new committed migrations with `npx prisma migrate deploy`.

The dev override publishes PostgreSQL and Redis on loopback only. If those
ports are occupied, set `HOST_POSTGRES_PORT` or `HOST_REDIS_PORT` and update the
corresponding host URL. Use Ctrl+C to stop the host processes and then
`docker compose -f compose.yaml -f compose.dev.yaml down` before switching back
to the full stack. Set `PORT` in `.env` and update Vite's `API_PROXY_TARGET` if
the host API port is occupied.

### Frontend development

Vite applies React and CSS changes in the browser as you save them. Game review
loads durable operation history when opened and polls only while the selected
operation is pending. Requests stay sequential, back off on temporary failures,
and are cancelled when you leave the page. A reload restores the saved job state.

Open [http://127.0.0.1:5173](http://127.0.0.1:5173). By default, Vite forwards requests
under `/api` to `http://127.0.0.1:3000` and strips the prefix. For a different backend port,
copy `frontend/.env.example` to `frontend/.env` and set `API_PROXY_TARGET`.
`VITE_API_BASE_URL` configures the public same-origin path at build time. Keep credentials
out of `VITE_*` environment variables because Vite exposes them to the browser.

For an iPad on the same trusted local network, run
`npm --prefix frontend run dev -- --host 0.0.0.0` and open
`http://<dev-machine-lan-ip>:5173`. The tablet still talks to Nest through the Vite
proxy. The development stack has no authentication and is intended for local use.

### Browser smoke test with real data

1. On Dashboard, enter a public Chess.com username such as `Hikaru`. Use **View
   saved games** to open that player's library without importing, or **Import
   games** to fetch recent games from Chess.com. After importing, confirm that
   the stored-game total and import summary appear.
2. Open **Games**, choose a game, and use the move arrows and **Flip board**.
3. Choose the selected player's side and select **Start analysis**. After completion,
   select a mistake to go back to that position and choose **Generate exercises**.
4. Open **Training** for the selected player. In **Scheduled training**, play the
   original mistake from the game and confirm that the board resets. Play an accepted
   move and confirm that the solved position and the next review date appear. The game
   review page shows the played and recommended moves for the relevant ply.
5. Open **Attempt history**, reload the page, and confirm both attempts remain. Return
   to Dashboard to confirm that the puzzle is upcoming and the attempt counts are
   updated. **Free practice** also lets you try scheduled and mastered exercises.

Game totals on Dashboard traverse the existing cursor APIs. The Games
list requests analysis history per visible game because game metadata has no analysis
status field. Analysis and generation show a busy state and support manual history
refresh; runs can fail or time out, and the number of usable puzzles depends on the
game and search settings. Chromium tablet emulation covers touch and layout. Physical
iPad Safari remains a separate verification step.
