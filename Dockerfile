# syntax=docker/dockerfile:1
FROM node:24.24.0-trixie-slim AS node-deps
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends openssl \
    && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci

FROM node-deps AS migrate
COPY prisma.config.ts ./
COPY prisma ./prisma
USER node
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]

FROM node-deps AS node-build
COPY prisma.config.ts tsconfig.json ./
COPY prisma ./prisma
COPY src ./src
RUN npm run build \
    && npm prune --omit=dev --omit=optional

FROM python:3.14.11-slim-trixie AS python-base

FROM python-base AS analyzer-build
WORKDIR /build
COPY analysis/pyproject.toml analysis/constraints.txt ./
COPY analysis/chessreplay_analysis ./chessreplay_analysis
RUN python -m venv /opt/analyzer \
    && /opt/analyzer/bin/pip install --no-cache-dir -c constraints.txt .

FROM python-base AS stockfish
ARG TARGETARCH
RUN apt-get update \
    && apt-get install -y --no-install-recommends curl \
    && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) engine=stockfish-linux-x86-64-universal; sha=9defc0d4e55d49c65a6d042f3e571a39fcea499ade6dbe741b53b8c65e03611f ;; \
      arm64) engine=stockfish-linux-arm64-universal; sha=fe26cfd1d9db4c8af3d21e24d9ff34cacb31c1f940085a7583da11796f2bac01 ;; \
      *) printf 'Unsupported Stockfish architecture: %s\n' "$TARGETARCH" >&2; exit 1 ;; \
    esac; \
    curl -fsSL --retry 3 "https://github.com/official-stockfish/Stockfish/releases/download/sf_19/$engine.tar.gz" -o /tmp/stockfish.tar.gz; \
    printf '%s  %s\n' "$sha" /tmp/stockfish.tar.gz | sha256sum -c -; \
    tar -xzf /tmp/stockfish.tar.gz -C /tmp; \
    install -D -m 755 "/tmp/stockfish/$engine" /out/bin/stockfish; \
    install -d /out/notices; \
    find /tmp/stockfish -maxdepth 1 -type f ! -name "$engine" -exec cp '{}' /out/notices/ \;; \
    test -s /out/notices/Copying.txt; \
    rm -rf /tmp/stockfish /tmp/stockfish.tar.gz

FROM python-base AS app
WORKDIR /app
RUN apt-get update \
    && apt-get install -y --no-install-recommends libatomic1 libstdc++6 \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --system --gid 1000 chessreplay \
    && useradd --system --uid 1000 --gid chessreplay --no-create-home chessreplay
COPY --from=node-deps /usr/local/bin/node /usr/local/bin/node
COPY --from=node-build /app/package.json /app/package.json
COPY --from=node-build /app/node_modules /app/node_modules
COPY --from=node-build /app/dist /app/dist
COPY --from=analyzer-build /opt/analyzer /opt/analyzer
COPY --from=stockfish /out/bin/stockfish /usr/local/bin/stockfish
COPY --from=stockfish /out/notices /usr/local/share/doc/stockfish
ENV NODE_ENV=production \
    ANALYZER_DIRECTORY=/app \
    ANALYZER_PYTHON=/opt/analyzer/bin/python \
    STOCKFISH_PATH=/usr/local/bin/stockfish
USER chessreplay
CMD ["node", "dist/main.js"]
