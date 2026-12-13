import 'reflect-metadata';

import assert from 'node:assert/strict';
import { execFileSync, fork } from 'node:child_process';
import { once } from 'node:events';
import { createConnection, createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { AnalyzerError, readSettings } from '../dist/analysis/analysis-contract.js';
import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { BackgroundWorker } from '../dist/background/background-worker.js';
import { DashboardRepository } from '../dist/dashboard/dashboard.repository.js';
import { WorkerModule } from '../dist/background/worker.module.js';
import { OperationsRepository } from '../dist/background/operations.repository.js';
import { ResultsRepository } from '../dist/background/results.repository.js';
import { jobId } from '../dist/background/job.js';
import { PythonAnalyzer } from '../dist/analysis/python-analyzer.js';
import { AppModule } from '../dist/app.module.js';
import { DatabaseService } from '../dist/database/database.service.js';
import { explanationProvider } from '../dist/explanations/explanation-provider.js';
import { GamesRepository } from '../dist/games/games.repository.js';
import { PuzzlesRepository } from '../dist/puzzles/puzzles.repository.js';
import { TrainingClock } from '../dist/training/training-clock.js';

const { TEST_DATABASE_URL, TEST_REDIS_URL } = process.env;
const redisUrl = URL.parse(TEST_REDIS_URL ?? '');
if (
  !redisUrl ||
  redisUrl.origin !== 'null' ||
  redisUrl.protocol !== 'redis:' ||
  redisUrl.host !== '127.0.0.1:56379' ||
  redisUrl.search ||
  redisUrl.hash
) {
  throw new Error(
    'Set TEST_REDIS_URL to the dedicated Compose redis-test service; see .env.example',
  );
}
process.env.REDIS_URL = redisUrl.href;
process.env.QUEUE_PREFIX = 'chessreplay-test-' + randomUUID();
process.env.JOB_RECONCILE_MS = '50';
process.env.JOB_BACKOFF_MS = '150';
if (!TEST_DATABASE_URL) {
  throw new Error('Set TEST_DATABASE_URL in .env or the shell; see .env.example');
}
const testDatabaseUrl = URL.parse(TEST_DATABASE_URL);
if (
  !testDatabaseUrl ||
  testDatabaseUrl.protocol !== 'postgresql:' ||
  testDatabaseUrl.host !== '127.0.0.1:55432' ||
  testDatabaseUrl.username !== 'chessreplay_test' ||
  testDatabaseUrl.pathname !== '/chessreplay_test_admin' ||
  testDatabaseUrl.search ||
  testDatabaseUrl.hash
) {
  throw new Error(
    'TEST_DATABASE_URL must point to the dedicated Compose postgres-test service; see README.md',
  );
}

const admin = new pg.Client({ connectionString: testDatabaseUrl.toString() });
const databaseName = 'chessreplay_test_' + randomUUID().replaceAll('-', '');
const databaseUrl = new URL(testDatabaseUrl);
databaseUrl.pathname = '/' + databaseName;

const pgn = readFileSync(new URL('./fixtures/game.pgn', import.meta.url), 'utf8');
const httpFetch = globalThis.fetch;
const chessComResponses = new Map();
const chessComRequests = [];
let databaseCreated = false;
let app;
let repository;
let client;
let apiUrl;
let analyzer;
let workerContext;
let worker;
let workerAnalyzer;

function migrate(url) {
  execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], {
    env: { ...process.env, DATABASE_URL: url.toString() },
    stdio: 'inherit',
  });
}

before(async () => {
  await admin.connect();
  await admin.query(`CREATE DATABASE "${databaseName}"`);
  databaseCreated = true;
  await admin.query(`ALTER DATABASE "${databaseName}" SET TimeZone = 'Europe/Warsaw'`);
  process.env.DATABASE_URL = databaseUrl.toString();
  migrate(databaseUrl);

  globalThis.fetch = async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, 'https://api.chess.com');
    chessComRequests.push(url.pathname);
    const reply = chessComResponses.get(url.pathname);
    assert.ok(reply, `Unexpected Chess.com request: ${url.pathname}`);
    return reply(init);
  };
  try {
    app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  } finally {
    globalThis.fetch = httpFetch;
  }
  await app.listen(0, '127.0.0.1');
  apiUrl = await app.getUrl();
  repository = app.get(GamesRepository);
  client = app.get(DatabaseService).client;
  analyzer = app.get(PythonAnalyzer);
  await startWorker();
});

async function makeWorker(overrides = {}) {
  const values = Object.entries(overrides).map(([key, value]) => [key, process.env[key], value]);
  let context;
  try {
    for (const [key, , value] of values) process.env[key] = value;
    context = await NestFactory.createApplicationContext(WorkerModule, {
      logger: false,
      abortOnError: false,
    });
  } finally {
    for (const [key, old] of values) {
      if (old === undefined) delete process.env[key];
      else process.env[key] = old;
    }
  }
  return {
    context,
    instance: context.get(BackgroundWorker),
    analyzer: context.get(PythonAnalyzer),
  };
}

async function startWorker(overrides) {
  const next = await makeWorker(overrides);
  workerContext = next.context;
  worker = next.instance;
  workerAnalyzer = next.analyzer;
  worker.start();
}

async function stopWorker() {
  await worker?.stop();
  await workerContext?.close();
  worker = undefined;
  workerContext = undefined;
}

async function withTestQueue(kind, fn) {
  const connection = new Redis(redisUrl.href, { maxRetriesPerRequest: 0, connectTimeout: 1_000 });
  const queue = new Queue(kind, { connection, prefix: process.env.QUEUE_PREFIX });
  queue.on('error', () => {
    connection.disconnect();
  });
  try {
    return await fn(queue);
  } finally {
    await queue.close();
    connection.disconnect();
  }
}

after(async () => {
  try {
    try {
      await stopWorker();
      for (const name of ['game-analysis', 'puzzle-generation']) {
        await withTestQueue(name, (queue) => queue.obliterate({ force: true }));
      }
      await app?.close();
    } finally {
      if (databaseCreated) await admin.query(`DROP DATABASE "${databaseName}" WITH (FORCE)`);
    }
  } finally {
    await admin.end();
  }
});

function game(externalGameId) {
  return {
    provider: 'test-fixture',
    externalGameId,
    sourceUrl: 'https://example.test/games/live/123456789',
    pgn,
    whiteUsername: 'maple_knight',
    blackUsername: 'river_bishop',
    endedAt: new Date('2026-11-22T18:45:20.123Z'),
  };
}

test('creates a game and preserves its metadata, timestamps, and original PGN', async () => {
  const input = game('8b331da0-b326-4d73-92d9-f94e36d4ef05');
  const stored = await repository.insertIfAbsent(input);
  const { id, createdAt, updatedAt, ...metadata } = stored;

  assert.match(id, /^[0-9a-f-]{36}$/);
  assert.ok(createdAt instanceof Date && Number.isFinite(+createdAt));
  assert.ok(updatedAt instanceof Date && Number.isFinite(+updatedAt));
  assert.deepEqual(metadata, input);
  assert.deepEqual(await client.game.findUniqueOrThrow({ where: { id } }), stored);
});

test('duplicate imports return the existing row without changing it', async () => {
  const input = game('duplicate');
  const first = await repository.insertIfAbsent(input);
  const duplicate = await repository.insertIfAbsent({ ...input, pgn: pgn + '\n' });

  assert.deepEqual(duplicate, first);
  assert.equal(await client.game.count({ where: { externalGameId: input.externalGameId } }), 1);
});

test('ignores stored IDs and timestamps when inserting under a new source key', async () => {
  const stored = await repository.insertIfAbsent(game('original-source'));
  const oldTimestamp = new Date('2000-01-01T00:00:00Z');
  const { id, createdAt, updatedAt, ...metadata } = await repository.insertIfAbsent({
    ...stored,
    externalGameId: 'new-source',
    createdAt: oldTimestamp,
    updatedAt: oldTimestamp,
  });

  assert.notEqual(id, stored.id);
  assert.ok(createdAt > oldTimestamp);
  assert.ok(updatedAt > oldTimestamp);
  assert.deepEqual(metadata, game('new-source'));
});

test('persists the original endedAt instant when the database defaults to Warsaw time', async (t) => {
  const verifier = new pg.Client({ connectionString: databaseUrl.toString() });
  t.after(() => verifier.end());
  await verifier.connect();
  const {
    rows: [settings],
  } = await verifier.query('SHOW TimeZone');
  assert.equal(settings.TimeZone, 'Europe/Warsaw');

  const input = game('timezone-regression');
  const stored = await repository.insertIfAbsent(input);
  assert.deepEqual(stored.endedAt, input.endedAt);

  const {
    rows: [persisted],
  } = await verifier.query(
    'SELECT (extract(epoch from "endedAt") * 1000)::bigint AS epoch_ms FROM public."Game" WHERE "id" = $1',
    [stored.id],
  );
  assert.equal(persisted.epoch_ms, String(input.endedAt.getTime()));
});

async function waitForBlockedInsert(blockerPid) {
  // Leave time to finish the transaction before the app's 2-second statement timeout.
  const deadline = performance.now() + 1_200;
  do {
    const { rowCount } = await admin.query(
      `SELECT pid
       FROM pg_stat_activity
       WHERE datname = $1
         AND state = 'active'
         AND query ~ '^[[:space:]]*INSERT INTO'
         AND $2::integer = ANY(pg_blocking_pids(pid))`,
      [databaseName, blockerPid],
    );
    if (rowCount > 0) return;
    await delay(10);
  } while (performance.now() < deadline);
  assert.fail('PostgreSQL did not report the repository INSERT waiting for the first transaction');
}

for (const outcome of ['COMMIT', 'ROLLBACK']) {
  test(`a blocked import handles a competing ${outcome}`, async () => {
    const input = game(`concurrent-${outcome.toLowerCase()}`);
    const competingInput = { ...input, pgn: input.pgn + '\n' };
    const blocker = new pg.Client({
      connectionString: databaseUrl.toString(),
      connectionTimeoutMillis: 2_000,
    });
    let pending;
    try {
      await blocker.connect();
      const {
        rows: [{ pid }],
      } = await blocker.query('SELECT pg_backend_pid() AS pid');
      await blocker.query('BEGIN');
      const {
        rows: [first],
      } = await blocker.query(
        `INSERT INTO public."Game" (
          "id", "provider", "externalGameId", "sourceUrl", "pgn",
          "whiteUsername", "blackUsername", "endedAt", "updatedAt"
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)
        RETURNING *`,
        [
          randomUUID(),
          input.provider,
          input.externalGameId,
          input.sourceUrl,
          input.pgn,
          input.whiteUsername,
          input.blackUsername,
          input.endedAt,
        ],
      );

      // Capture either result while polling to avoid an unhandled rejection.
      pending = repository.insertIfAbsent(competingInput).then(
        (value) => ({ ok: true, value }),
        (error) => ({ ok: false, error }),
      );
      await waitForBlockedInsert(pid);
      await blocker.query(outcome);

      const result = await pending;
      if (!result.ok) throw result.error;
      const stored = result.value;
      if (outcome === 'COMMIT') {
        assert.deepEqual(stored, first);
      } else {
        const { id, createdAt, updatedAt, ...metadata } = stored;
        assert.notEqual(id, first.id);
        assert.ok(createdAt instanceof Date && updatedAt instanceof Date);
        assert.deepEqual(metadata, competingInput);
      }

      const rows = await client.game.findMany({
        where: { provider: input.provider, externalGameId: input.externalGameId },
      });
      assert.deepEqual(rows, [stored]);
    } finally {
      // Closing the connection rolls back any transaction left open by a failed assertion.
      try {
        await blocker.end();
      } finally {
        await pending;
      }
    }
  });
}

test('PostgreSQL rejects duplicate source identities and permits the same ID for another provider', async () => {
  const input = game('composite-key');
  const first = await client.game.create({ data: input });
  await assert.rejects(client.game.create({ data: input }), (error) => {
    assert.equal(error.code, 'P2002');
    assert.equal(
      error.meta?.driverAdapterError?.cause?.constraint?.index,
      'Game_provider_externalGameId_key',
    );
    return true;
  });

  const second = await repository.insertIfAbsent({ ...input, provider: 'test-provider' });
  assert.notEqual(second.id, first.id);
  assert.equal(second.externalGameId, first.externalGameId);
});

test('PostgreSQL independently enforces the primary key and required PGN', async () => {
  const first = await repository.insertIfAbsent(game('primary-key'));
  await assert.rejects(
    client.game.create({ data: { ...game('other-source'), id: first.id } }),
    (error) => {
      assert.equal(error.code, 'P2002');
      assert.equal(error.meta?.driverAdapterError?.cause?.constraint?.index, 'Game_pkey');
      return true;
    },
  );
  await assert.rejects(
    client.$executeRaw`UPDATE "Game" SET "pgn" = NULL WHERE "id" = ${first.id}::uuid`,
    { code: 'P2010', message: /23502.*null value in column "pgn"/s },
  );
});

function archiveGame(username, id, secondsAfterStart, fields = {}) {
  return {
    url: `https://www.chess.com/game/live/${id}`,
    uuid: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
    pgn,
    rules: 'chess',
    time_class: 'rapid',
    end_time: Date.UTC(2026, 10, 1) / 1000 + secondsAfterStart,
    white: { username },
    black: { username: 'other_player' },
    ...fields,
  };
}

function mockArchives(username, months) {
  const path = `/pub/player/${username}/games`;
  chessComResponses.set(`${path}/archives`, () =>
    Response.json({
      archives: Object.keys(months).map((month) => `https://api.chess.com${path}/${month}`),
    }),
  );
  for (const [month, games] of Object.entries(months)) {
    chessComResponses.set(`${path}/${month}`, () => Response.json({ games }));
  }
}

async function request(path, { status = 200, ...init } = {}) {
  const url = new URL(path, apiUrl);
  const response = await httpFetch(url, init);
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
  if (typeof body?.statusUrl === 'string') {
    assert.equal(response.headers.get('location'), body.statusUrl);
    const statusUrl = new URL(body.statusUrl, url);
    assert.equal(statusUrl.origin, url.origin);
    body.statusUrl = statusUrl.pathname;
  }
  return body;
}

function importGames(body, status = 200) {
  return request('/games/import', {
    status,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

test('imports one game, normalizes the username, and returns all stored details by ID', async () => {
  const entry = archiveGame('single_import', 800001, 10);
  mockArchives('single_import', { '2026/11': [entry] });

  const result = await importGames({ username: '  SINGLE_IMPORT ', limit: 1 });
  const [id] = result.gameIds;
  assert.deepEqual(result, {
    username: 'single_import',
    selectedCount: 1,
    importedCount: 1,
    existingCount: 0,
    gameIds: [id],
    scanStatus: 'complete',
  });
  const detail = await request(`/games/${id}`);
  const { createdAt, updatedAt, ...data } = detail;
  assert.ok(Number.isFinite(Date.parse(createdAt)) && Number.isFinite(Date.parse(updatedAt)));
  assert.deepEqual(data, {
    id,
    provider: 'chess.com',
    externalGameId: entry.uuid,
    sourceUrl: entry.url,
    pgn,
    whiteUsername: 'single_import',
    blackUsername: 'other_player',
    endedAt: new Date(entry.end_time * 1000).toISOString(),
  });
});

test('rejects an oversized archive PGN before persistence and accepts the next valid import', async () => {
  const username = 'oversized_import';
  const entry = archiveGame(username, 906001, 10);
  mockArchives(username, { '2026/11': [{ ...entry, pgn: pgn + 'é'.repeat(131_073) }] });
  assert.equal((await importGames({ username, limit: 1 }, 502)).code, 'invalid_upstream_response');
  assert.equal(
    await client.game.count({ where: { provider: 'chess.com', externalGameId: entry.uuid } }),
    0,
  );
  mockArchives(username, { '2026/11': [entry] });
  const {
    gameIds: [id],
  } = await importGames({ username, limit: 1 });
  assert.equal((await request(`/games/${id}`)).pgn, pgn);
});

test('applies custom and default limits in newest-first order and counts new and existing games', async () => {
  const username = 'multi_import';
  const recent = Array.from({ length: 19 }, (_, i) => archiveGame(username, 810001 + i, i));
  const older = [archiveGame(username, 820001, -1), archiveGame(username, 820002, -2)];
  mockArchives(username, { '2026/10': older, '2026/11': recent });

  const custom = await importGames({ username, limit: 2 });
  assert.equal(custom.selectedCount, 2);
  assert.equal(custom.importedCount, 2);
  assert.equal(custom.existingCount, 0);
  assert.equal(
    chessComRequests.filter((path) => path.endsWith('/multi_import/games/2026/10')).length,
    0,
  );

  const full = await importGames({ username });
  assert.equal(full.selectedCount, 20);
  assert.equal(full.importedCount, 18);
  assert.equal(full.existingCount, 2);
  assert.deepEqual(full.gameIds.slice(0, 2), custom.gameIds);
  const details = await Promise.all(full.gameIds.map((id) => request(`/games/${id}`)));
  assert.deepEqual(
    details.map((game) => game.externalGameId),
    [...recent.toReversed(), older[0]].map((game) => game.uuid),
  );
});

test('repeated imports return the same IDs and leave stored PGN, timestamps, and metadata intact', async () => {
  const username = 'repeat_import';
  const entry = archiveGame(username, 830001, 20);
  mockArchives(username, { '2026/11': [entry] });
  const first = await importGames({ username });
  const [id] = first.gameIds;
  const before = await request(`/games/${id}`);
  mockArchives(username, {
    '2026/11': [{ ...entry, pgn: entry.pgn + ' {Edited}', black: { username: 'replacement' } }],
  });

  const second = await importGames({ username });
  assert.deepEqual(second, { ...first, importedCount: 0, existingCount: 1 });
  assert.deepEqual(await request(`/games/${id}`), before);
});

test('concurrent imports count exactly one insert per source game', async () => {
  const username = 'parallel_import';
  const entries = [archiveGame(username, 840001, 10), archiveGame(username, 840002, 20)];
  mockArchives(username, { '2026/11': entries });
  const imports = await Promise.all(Array.from({ length: 4 }, () => importGames({ username })));

  for (const result of imports) {
    assert.equal(result.selectedCount, 2);
    assert.equal(result.importedCount + result.existingCount, 2);
    assert.deepEqual(result.gameIds, imports[0].gameIds);
  }
  assert.equal(
    imports.reduce((sum, result) => sum + result.importedCount, 0),
    2,
  );
  assert.equal(await client.game.count({ where: { whiteUsername: username } }), 2);
});

test('distinguishes fewer eligible games, an exhausted empty scan, and an archive-limited scan', async () => {
  mockArchives('few_games', { '2026/11': [archiveGame('few_games', 850001, 10)] });
  const few = await importGames({ username: 'few_games', limit: 5 });
  assert.equal(few.scanStatus, 'complete');
  assert.equal(few.selectedCount, 1);

  mockArchives('empty_games', { '2026/11': [] });
  assert.deepEqual(await importGames({ username: 'empty_games' }), {
    username: 'empty_games',
    selectedCount: 0,
    importedCount: 0,
    existingCount: 0,
    gameIds: [],
    scanStatus: 'complete',
  });

  mockArchives('limited_import', {
    '2026/11': [archiveGame('limited_import', 850002, 20)],
    '2026/10': [],
    '2026/09': [],
    '2026/08': [],
    '2026/07': [],
    '2026/06': [],
    '2026/05': [],
  });
  const partial = await importGames({ username: 'limited_import', limit: 5 });
  assert.equal(partial.scanStatus, 'archive_limit_reached');
  assert.equal(partial.selectedCount, 1);
  assert.equal(partial.importedCount, 1);
  assert.equal(
    chessComRequests.some((path) => path.endsWith('/limited_import/games/2026/05')),
    false,
  );
});

test('maps upstream failures without returning upstream content or writing scanned games', async () => {
  const failures = [
    [404, 404, 'player_not_found'],
    [429, 503, 'rate_limited'],
    [502, 502, 'upstream_server_error'],
    [200, 502, 'invalid_upstream_response'],
  ];
  for (const [upstreamStatus, apiStatus, code] of failures) {
    const username = `upstream_${upstreamStatus}`;
    chessComResponses.set(
      `/pub/player/${username}/games/archives`,
      () => new Response('private upstream content', { status: upstreamStatus }),
    );
    const result = await importGames({ username }, apiStatus);
    assert.equal(result.code, code);
    assert.deepEqual(Object.keys(result).sort(), ['code', 'message']);
    assert.doesNotMatch(result.message, /private upstream content/);
  }

  mockArchives('later_failure', {
    '2026/11': [archiveGame('later_failure', 850003, 20)],
    '2026/10': [],
  });
  chessComResponses.set('/pub/player/later_failure/games/2026/10', () => {
    throw new TypeError('private network error');
  });
  assert.equal((await importGames({ username: 'later_failure' }, 502)).code, 'network_error');
  assert.equal(await client.game.count({ where: { whiteUsername: 'later_failure' } }), 0);
});

test('reports confirmed progress after a PostgreSQL write failure and can safely retry', async () => {
  const username = 'partial_write';
  mockArchives(username, {
    '2026/11': [
      archiveGame(username, 800099, 20),
      archiveGame(username, 800098, 30),
      archiveGame(username, 800097, 10),
    ],
  });
  await client.$executeRaw`ALTER TABLE "Game" ADD CONSTRAINT test_reject_game
    CHECK ("sourceUrl" <> 'https://www.chess.com/game/live/800099')`;
  let failed;
  try {
    failed = await importGames({ username }, 503);
    assert.equal(failed.code, 'database_error');
    assert.equal(failed.message, 'Could not persist all selected games');
    const [persisted] = await client.game.findMany({ where: { whiteUsername: username } });
    assert.equal(persisted.externalGameId, archiveGame(username, 800098, 30).uuid);
    assert.deepEqual(failed.progress, {
      username,
      selectedCount: 3,
      importedCount: 1,
      existingCount: 0,
      gameIds: [persisted.id],
      scanStatus: 'complete',
    });
    assert.equal(await client.game.count({ where: { whiteUsername: username } }), 1);
  } finally {
    await client.$executeRaw`ALTER TABLE "Game" DROP CONSTRAINT test_reject_game`;
  }
  const retried = await importGames({ username });
  assert.equal(retried.importedCount, 2);
  assert.equal(retried.existingCount, 1);
  assert.equal(retried.gameIds[0], failed.progress.gameIds[0]);
});

test('lists metadata without PGN, filters both colors, and paginates tied end times by ID', async () => {
  const username = 'page_player';
  const entry = game('page-white');
  const white = await repository.insertIfAbsent({ ...entry, whiteUsername: username });
  const black = await repository.insertIfAbsent({
    ...entry,
    externalGameId: 'page-black',
    blackUsername: username,
  });
  const older = await repository.insertIfAbsent({
    ...entry,
    externalGameId: 'page-older',
    whiteUsername: username,
    endedAt: new Date(entry.endedAt.getTime() - 1_000),
  });
  const at = entry.endedAt;
  const lowerId = '00000000-0000-4000-8000-000000000311';
  const higherId = '00000000-0000-4000-8000-000000000312';
  const analysisFields = {
    status: 'COMPLETED',
    contractVersion: 2,
    settings: {},
    startedAt: at,
    completedAt: at,
    leaseUntil: at,
  };
  await client.analysis.createMany({
    data: [
      { id: lowerId, gameId: white.id, scope: 'WHITE', fingerprint: 'tied', createdAt: at },
      { id: higherId, gameId: white.id, scope: 'BLACK', fingerprint: 'tied', createdAt: at },
      { gameId: white.id, scope: 'BOTH', fingerprint: 'older', createdAt: older.endedAt },
      { gameId: black.id, scope: 'BOTH', fingerprint: 'legacy', createdAt: at },
    ].map((analysis) => ({ ...analysisFields, ...analysis, attemptId: randomUUID() })),
  });
  await client.backgroundOperation.createMany({
    data: [
      { kind: 'ANALYSIS', status: 'RETRYING', dispatchAt: new Date('2099-01-01Z') },
      { kind: 'GENERATION', status: 'COMPLETED', completedAt: at },
    ].map((op) => ({ analysisId: higherId, revision: 'test', ...op })),
  });

  const expected = [[white.id, black.id].sort().reverse(), [older.id]].flat();
  const first = await request('/games?limit=1&username=%20PAGE_PLAYER%20');
  assert.equal(first.games[0].id, expected[0]);
  assert.ok(first.nextCursor);
  assert.equal('pgn' in first.games[0], false);

  const second = await request(`/games?limit=2&username=page_player&cursor=${first.nextCursor}`);
  assert.deepEqual(
    second.games.map((game) => game.id),
    expected.slice(1),
  );
  assert.equal(second.nextCursor, null);
  assert.ok(second.games.every((game) => !('pgn' in game)));

  const statuses = new Map([
    [white.id, 'RETRYING'],
    [black.id, 'COMPLETED'],
    [older.id, null],
  ]);
  for (const row of [...first.games, ...second.games]) {
    assert.equal(row.latestAnalysisStatus, statuses.get(row.id));
  }
  const history = await request(`/games/${white.id}/analyses`);
  assert.equal(history[0].id, higherId);
  assert.equal(history[0].status, statuses.get(white.id));

  const unfiltered = await request('/games?limit=100');
  assert.ok(expected.every((id) => unfiltered.games.some((game) => game.id === id)));
  assert.deepEqual(await request('/games?username=missing_from_database'), {
    games: [],
    nextCursor: null,
  });
});

test('rejects invalid input and returns 404 for a valid but unknown game ID', async () => {
  const count = chessComRequests.length;
  for (const body of [
    {},
    { username: 2 },
    { username: 'a/b' },
    { username: ' ' },
    { username: 'valid', limit: '2' },
    { username: 'valid', limit: null },
    { username: 'valid', limit: 0 },
    { username: 'valid', limit: 21 },
    { username: 'valid', limit: 1.5 },
  ]) {
    assert.equal((await importGames(body, 400)).code, 'invalid_input');
  }
  assert.equal(chessComRequests.length, count);
  for (const path of [
    '/games?limit=101',
    '/games?limit=1.5',
    '/games?cursor=abc',
    '/games?username=a%2Fb',
    '/games/bad-id',
  ]) {
    assert.equal((await request(path, { status: 400 })).code, 'invalid_input');
  }
  assert.equal((await request(`/games/${randomUUID()}`, { status: 404 })).code, 'game_not_found');
});

function registerAnalysis(id, body, status = 202) {
  return puzzlePost(`/games/${id}/analyze`, body, status);
}

async function until(probe, message, timeout = 8_000) {
  const end = performance.now() + timeout;
  do {
    const result = await probe();
    if (result) return result;
    await delay(25);
  } while (performance.now() < end);
  assert.fail(message);
}

function terminal(path) {
  return until(async () => {
    const row = await request(path);
    return ['COMPLETED', 'FAILED'].includes(row.status) && row;
  }, `Operation did not finish: ${path}`);
}

async function analyze(id, body, status = 202) {
  const accepted = await registerAnalysis(id, body, status);
  if (status !== 202) return accepted;
  assert.equal(accepted.statusUrl, `/analyses/${accepted.id}`);
  const result = await terminal(accepted.statusUrl);
  return { ...result, reused: accepted.reused, statusUrl: accepted.statusUrl };
}

function candidate(ply = 6) {
  return {
    ply,
    moveNumber: 3,
    color: 'black',
    fen: 'r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3',
    playedMove: 'g8f6',
    bestMove: 'g7g6',
    bestEvaluation: { kind: 'cp', value: 30, winning: null },
    playedEvaluation: { kind: 'mate', value: -1, winning: false },
    centipawnLoss: null,
    principalVariation: ['g7g6', 'h5f3'],
  };
}

function mockAnalyzer(
  t,
  run = async () => ({ engineVersion: 'Stockfish fixture', positions: 3, mistakes: [candidate()] }),
) {
  const state = { engine: 'test-engine-v1' };
  t.mock.method(workerAnalyzer, 'prepare', async () => ({
    executable: '/stockfish',
    identity: state.engine,
  }));
  const call = t.mock.method(workerAnalyzer, 'run', run);
  return { state, call };
}

test('persists analysis and candidates, returns history and details, and reuses equivalent settings', async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-success'));
  const { call } = mockAnalyzer(t);
  const started = await analyze(stored.id, { scope: 'black' });
  assert.equal(started.status, 'COMPLETED');
  assert.equal(started.reused, false);
  assert.equal(started.mistakeCount, 1);
  assert.ok(Number.isInteger(started.durationMs));
  const [, inputPgn, scope, settings] = call.mock.calls[0].arguments;
  assert.equal(inputPgn, stored.pgn);
  assert.equal(scope, 'black');
  assert.deepEqual(settings, readSettings({}));

  const repeated = await registerAnalysis(
    stored.id,
    { scope: 'black', settings: { depth: 12, max_positions: 100 } },
    200,
  );
  assert.equal(repeated.id, started.id);
  assert.equal(repeated.reused, true);
  assert.equal(repeated.status, 'COMPLETED');
  assert.equal(call.mock.callCount(), 1);
  const history = await request(`/games/${stored.id}/analyses`);
  assert.equal(history.length, 1);
  assert.equal(history[0].id, started.id);
  assert.equal(history[0].scope, 'BLACK');
  assert.equal(history[0].status, 'COMPLETED');
  assert.equal(history[0].engineVersion, 'Stockfish fixture');
  assert.equal(history[0].contractVersion, 2);
  assert.deepEqual(history[0].settings, settings);
  for (const field of ['startedAt', 'completedAt', 'createdAt']) {
    assert.ok(Number.isFinite(Date.parse(history[0][field])));
  }
  for (const field of ['mistakes', 'fingerprint', 'attemptId', 'leaseUntil']) {
    assert.equal(field in history[0], false);
  }
  const details = await request(`/analyses/${started.id}`);
  const { id, ...mistake } = details.mistakes[0];
  assert.ok(id);
  assert.deepEqual(mistake, { ...candidate(), color: 'BLACK' });
});

test('different settings and sides produce separate analyses and keep engine metadata', async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-settings'));
  const { state, call } = mockAnalyzer(t, async () => ({
    engineVersion: 'Stockfish fixture',
    positions: 1,
    mistakes: [],
  }));
  const original = await analyze(stored.id, {});
  const newSettings = await analyze(stored.id, { settings: { depth: 13 } });
  state.engine = 'test-engine-v2';
  const newSide = await analyze(stored.id, { scope: 'black' });
  assert.equal(new Set([original.id, newSettings.id, newSide.id]).size, 3);
  for (const result of [original, newSettings, newSide]) {
    assert.equal(result.status, 'COMPLETED', result.failureCode ?? undefined);
  }
  assert.equal(original.engineIdentity, 'test-engine-v1');
  assert.equal(newSide.engineIdentity, 'test-engine-v2');
  assert.equal(call.mock.callCount(), 3);
});

test('oversized legacy PGN fails through the analysis worker without retrying', async (t) => {
  t.mock.method(workerAnalyzer, 'prepare', async () => ({
    executable: '/stockfish',
    identity: 'test-engine',
  }));
  const stored = await repository.insertIfAbsent({
    ...game('large-legacy-game'),
    pgn: 'é'.repeat(131_073),
  });
  const result = await analyze(stored.id, {});
  assert.equal(result.status, 'FAILED');
  assert.equal(result.failureCode, 'analyzer_input_limit');
  assert.equal(result.attempts, 1);
  assert.equal(result.retryable, false);
});

test('reads analysis status and results from one snapshot during worker completion', async () => {
  const writer = new pg.Client({
    connectionString: databaseUrl.toString(),
    connectionTimeoutMillis: 2_000,
  });
  await stopWorker();
  let pending;
  try {
    const saved = await repository.insertIfAbsent(game('analysis-read-snapshot'));
    const accepted = await registerAnalysis(saved.id, {});
    await writer.connect();
    const {
      rows: [{ pid }],
    } = await writer.query('SELECT pg_backend_pid() AS pid');
    await writer.query('BEGIN');
    await writer.query('LOCK TABLE "BackgroundOperation" IN ACCESS EXCLUSIVE MODE');

    const historyUrl = `/games/${saved.id}/analyses`;
    pending = Promise.allSettled([request(accepted.statusUrl), request(historyUrl)]);
    // Both reads have reached the separate Prisma query for the operation.
    // Commit the result before that query can read the operation row.
    await until(
      async () => {
        const { rowCount } = await admin.query(
          `SELECT pid FROM pg_stat_activity
           WHERE datname = $1 AND state = 'active'
             AND query ~ '^[[:space:]]*SELECT' AND query LIKE '%"BackgroundOperation"%'
             AND $2::integer = ANY(pg_blocking_pids(pid))`,
          [databaseName, pid],
        );
        return rowCount === 2;
      },
      'PostgreSQL did not report both analysis reads waiting on the operation table',
      1_200,
    );
    await writer.query(
      `UPDATE "Analysis"
       SET status = 'COMPLETED', "engineIdentity" = 'snapshot-engine', "engineVersion" = 'Stockfish fixture',
           positions = 1, "durationMs" = 10, "completedAt" = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [accepted.id],
    );
    await writer.query(
      `UPDATE "BackgroundOperation" SET status = 'COMPLETED', "completedAt" = CURRENT_TIMESTAMP
       WHERE "analysisId" = $1`,
      [accepted.id],
    );
    await writer.query('COMMIT');

    const [details, [history]] = (await pending).map((result) => {
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    });
    assert.deepEqual(
      [details, history].map(({ status, engineIdentity }) => ({ status, engineIdentity })),
      [
        { status: 'QUEUED', engineIdentity: null },
        { status: 'QUEUED', engineIdentity: null },
      ],
    );

    const fresh = await request(accepted.statusUrl);
    assert.equal(fresh.status, 'COMPLETED');
    assert.equal(fresh.engineIdentity, 'snapshot-engine');
  } finally {
    try {
      await writer.end();
    } finally {
      await pending;
      await startWorker();
    }
  }
});

test('accepts equivalent work once and limits independent executions outside any transaction', async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-concurrent'));
  const other = await repository.insertIfAbsent(game('analysis-other'));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { call } = mockAnalyzer(t, async () => {
    entered.resolve();
    await release.promise;
    return { engineVersion: 'Stockfish fixture', positions: 0, mistakes: [] };
  });
  const first = await registerAnalysis(stored.id, {});
  let second;
  try {
    await Promise.race([
      entered.promise,
      delay(4_000, undefined, { ref: false }).then(() => assert.fail('Worker did not start')),
    ]);
    const history = await request(`/games/${stored.id}/analyses`);
    assert.equal(history[0].status, 'RUNNING');
    const duplicate = await registerAnalysis(stored.id, {});
    assert.equal(duplicate.id, first.id);
    assert.equal(duplicate.reused, true);
    second = await registerAnalysis(other.id, {});
    assert.equal(second.status, 'QUEUED');
    assert.equal(call.mock.callCount(), 1);
    assert.equal((await request('/health')).database, 'up');
  } finally {
    release.resolve();
    await terminal(first.statusUrl);
    if (second) await terminal(second.statusUrl);
  }
  assert.equal(call.mock.callCount(), 2);
});

test('the database grants a single claim and rejects results from replaced attempts', async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-database-claim'));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  mockAnalyzer(t, async () => {
    entered.resolve();
    await release.promise;
    return { engineVersion: 'old fixture', positions: 0, mistakes: [] };
  });
  const operations = workerContext.get(OperationsRepository);
  const started = await registerAnalysis(stored.id, {});
  try {
    await until(
      async () => (await request(started.statusUrl)).status === 'RUNNING',
      'Worker did not claim job',
    );
    await entered.promise;
    const former = await client.backgroundOperation.findFirstOrThrow({
      where: { analysisId: started.id },
    });
    const data = { version: 1, operationId: former.id, delivery: former.delivery };
    const claims = await Promise.all(
      Array.from({ length: 4 }, () => operations.claim('ANALYSIS', data, 90_000)),
    );
    assert.ok(claims.every((claim) => claim === undefined));
    assert.equal(
      await operations.fail(former, 'worker_interrupted', new Date(Date.now() + 60_000)),
      true,
    );
    const retry = await operations.claim(
      'ANALYSIS',
      { ...data, delivery: former.delivery + 1 },
      90_000,
    );
    assert.ok(retry);
    assert.notEqual(retry.owner, former.owner);
    assert.equal(await operations.fail(former, 'database_error'), false);
    const results = workerContext.get(ResultsRepository);
    assert.equal(
      await results.completeAnalysis(
        { ...retry, owner: former.owner },
        {
          engineVersion: 'old fixture',
          positions: 0,
          mistakes: [],
        },
        1,
        'old',
      ),
      false,
    );
    assert.equal(
      await results.completeAnalysis(
        retry,
        {
          engineVersion: 'new fixture',
          positions: 0,
          mistakes: [],
        },
        1,
        'new',
      ),
      true,
    );
  } finally {
    release.resolve();
  }
  assert.equal((await terminal(started.statusUrl)).engineVersion, 'new fixture');
});

test('persists sanitized terminal failures and retries temporary failures with the same ID', async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-retry'));
  let fail = true;
  const { call } = mockAnalyzer(t, async () => {
    if (fail) throw new AnalyzerError('analyzer_timeout');
    return { engineVersion: 'Stockfish fixture', positions: 3, mistakes: [candidate()] };
  });
  const failed = await analyze(stored.id, {});
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.attempts, 3);
  assert.equal(failed.failureCode, 'analyzer_timeout');
  assert.equal(failed.retryable, true);
  assert.deepEqual(failed.mistakes, []);
  fail = false;
  const recovery = await puzzlePost(`/analyses/${failed.id}/retry`, {}, 202);
  const completed = await terminal(recovery.statusUrl);
  assert.equal(completed.id, failed.id);
  assert.equal(completed.failureCode, null);
  assert.equal(completed.mistakeCount, 1);
  assert.equal(call.mock.callCount(), 4);
});

test('does not retry invalid PGN and never executes a rolled-back registration', async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-no-retry'));
  const { call } = mockAnalyzer(t, async () => {
    throw new AnalyzerError('invalid_pgn', { cause: new Error('private data') });
  });
  await client.$executeRaw`ALTER TABLE "BackgroundOperation" ADD CONSTRAINT test_no_registration CHECK (false) NOT VALID`;
  try {
    assert.equal((await registerAnalysis(stored.id, {}, 503)).code, 'database_error');
    assert.deepEqual(await request(`/games/${stored.id}/analyses`), []);
    assert.equal(call.mock.callCount(), 0);
  } finally {
    await client.$executeRaw`ALTER TABLE "BackgroundOperation" DROP CONSTRAINT test_no_registration`;
  }
  const failed = await analyze(stored.id, {});
  assert.equal(failed.failureCode, 'invalid_pgn');
  assert.equal(failed.attempts, 1);
  assert.equal(failed.retryable, false);
  assert.doesNotMatch(JSON.stringify(failed), /private data|stack/);
  assert.equal(
    (await puzzlePost(`/analyses/${failed.id}/retry`, {}, 409)).code,
    'retry_not_available',
  );
});

test('rolls back results and all candidates if a candidate insert fails', async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-atomic'));
  mockAnalyzer(t, async () => ({
    engineVersion: 'Stockfish fixture',
    positions: 3,
    mistakes: [candidate(), candidate(7)],
  }));
  await client.$executeRaw`ALTER TABLE "Mistake" ADD CONSTRAINT test_reject_candidate CHECK ("ply" <> 7)`;
  try {
    const persisted = await analyze(stored.id, {});
    assert.equal(persisted.failureCode, 'database_error');
    assert.doesNotMatch(JSON.stringify(persisted), /constraint|SELECT|test_reject/);
    assert.equal(persisted.status, 'FAILED');
    assert.equal(persisted.positions, null);
    assert.equal(persisted.engineVersion, null);
    assert.equal(persisted.mistakeCount, 0);
    assert.deepEqual(persisted.mistakes, []);
  } finally {
    await client.$executeRaw`ALTER TABLE "Mistake" DROP CONSTRAINT test_reject_candidate`;
  }
});

test('rejects invalid analysis parameters and returns 404 for missing games or analyses', async () => {
  const stored = await repository.insertIfAbsent(game('analysis-missing'));
  for (const input of [
    { scope: 'red' },
    { settings: null },
    { settings: { depth: 0 } },
    { settings: { threads: 2.5 } },
    { settings: { invalid: 0 } },
    { extra: 'ignored' },
  ])
    assert.equal((await analyze(stored.id, input, 400)).code, 'invalid_input');
  assert.equal((await analyze('bad-id', {}, 400)).code, 'invalid_input');
  assert.equal((await analyze(randomUUID(), {}, 404)).code, 'game_not_found');
  assert.equal(
    (await request(`/games/${randomUUID()}/analyses`, { status: 404 })).code,
    'game_not_found',
  );
  assert.equal(
    (await request(`/analyses/${randomUUID()}`, { status: 404 })).code,
    'analysis_not_found',
  );
  assert.deepEqual(await request(`/games/${stored.id}/analyses`), []);
});

test('cascades deletion from game to analysis and its candidates', async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-cascade'));
  mockAnalyzer(t);
  const analysis = await analyze(stored.id, {});
  await client.game.delete({ where: { id: stored.id } });
  assert.equal(await client.analysis.count({ where: { id: analysis.id } }), 0);
  assert.equal(await client.mistake.count({ where: { analysisId: analysis.id } }), 0);
});

test('committed jobs still finish after the HTTP client cancels its request', async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-disconnect'));
  const { call } = mockAnalyzer(t);
  const controller = new AbortController();
  const response = await httpFetch(new URL(`/games/${stored.id}/analyze`, apiUrl), {
    method: 'POST',
    signal: controller.signal,
  });
  assert.equal(response.status, 202);
  const statusUrl = response.headers.get('location');
  controller.abort();
  assert.ok(statusUrl);
  assert.equal((await terminal(new URL(statusUrl, response.url))).status, 'COMPLETED');
  assert.equal(call.mock.callCount(), 1);
});

test(
  'real Python and Stockfish analysis through REST',
  { skip: process.env.RUN_REAL_ANALYZER !== '1' },
  async () => {
    const realPgn = readFileSync(
      new URL('../analysis/tests/fixtures/short-mate.pgn', import.meta.url),
      'utf8',
    );
    const stored = await repository.insertIfAbsent({
      ...game('real-analyzer-smoke'),
      pgn: realPgn,
    });
    const result = await analyze(stored.id, {
      scope: 'black',
      settings: { max_positions: 3, depth: 8 },
    });
    assert.equal(result.status, 'COMPLETED');
    const details = await request(`/analyses/${result.id}`);
    assert.match(details.engineVersion, /stockfish/i);
    assert.equal(details.positions, 3);
    assert.ok(
      details.mistakes.some(
        (mistake) => mistake.ply === 6 && mistake.playedEvaluation.kind === 'mate',
      ),
    );

    const missedMate = realPgn.replace('Qxf7#', 'Qh3');
    const other = await repository.insertIfAbsent({
      ...game('real-puzzle-smoke'),
      pgn: missedMate,
    });
    const white = await analyze(other.id, {
      scope: 'white',
      settings: { max_positions: 4, depth: 12 },
    });
    const page = await generatePuzzles(white.id, { afterPly: 6, limit: 1 });
    assert.equal(page.createdCount, 1, JSON.stringify(page));
    const [puzzle] = page.puzzleIds;
    const path = `/puzzles/${puzzle}/check`;
    assert.deepEqual(await puzzlePost(path, { move: 'h5f7' }), {
      correct: true,
      outcome: 'correct',
    });
    assert.deepEqual(await puzzlePost(path, { move: 'h5h3' }), {
      correct: false,
      outcome: 'incorrect',
    });
  },
);

for (const initiallyHasUuid of [false, true]) {
  const order = initiallyHasUuid ? 'uuid-first' : 'url-first';
  test(`reconciles ${order} imports without changing the stored game or analysis links`, async (t) => {
    const username = `identity_${order}`;
    const entry = archiveGame(username, initiallyHasUuid ? 870001 : 870002, 40);
    const withoutUuid = { ...entry, uuid: undefined };
    mockArchives(username, { '2026/11': [initiallyHasUuid ? entry : withoutUuid] });
    const first = await importGames({ username });
    assert.equal(first.importedCount, 1);
    const [id] = first.gameIds;
    const before = await request(`/games/${id}`);
    mockAnalyzer(t);
    const analysis = await analyze(id, {});

    const next = initiallyHasUuid ? withoutUuid : entry;
    mockArchives(username, {
      '2026/11': [
        {
          ...next,
          pgn: next.pgn + '\n{Changed PGN}',
          black: { username: 'different_opponent' },
        },
      ],
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const repeated = await importGames({ username });
      assert.deepEqual(repeated.gameIds, [id]);
      assert.equal(repeated.existingCount, 1);
      assert.equal(repeated.importedCount, 0);
    }
    const after = await request(`/games/${id}`);
    assert.deepEqual(after, { ...before, externalGameId: entry.uuid });
    assert.equal(
      await client.game.count({ where: { provider: 'chess.com', whiteUsername: username } }),
      1,
    );
    assert.equal((await request(`/analyses/${analysis.id}`)).gameId, id);
  });
}

function providerGame(entry, withUuid = true) {
  return {
    ...game('unused'),
    provider: 'chess.com',
    sourceUrl: entry.url,
    externalGameId: withUuid ? entry.uuid : `url:${entry.url}`,
    whiteUsername: entry.white.username,
  };
}

test('concurrent mixed-identity writes create exactly one row and do not replace original metadata', async () => {
  const entry = archiveGame('mixed_identity', 870003, 40);
  const versions = [
    providerGame(entry, false),
    { ...providerGame(entry), pgn: pgn + '\n{UUID payload}' },
  ];
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, index) =>
      repository.insertIfAbsentWithStatus(versions[index % 2]),
    ),
  );
  const [created, ...extra] = results.filter((result) => result.created);
  assert.ok(created);
  assert.deepEqual(extra, []);
  assert.ok(results.every(({ game }) => game.id === created.game.id));
  const rows = await client.game.findMany({
    where: { provider: 'chess.com', sourceUrl: entry.url },
  });
  assert.deepEqual(rows, [{ ...created.game, externalGameId: entry.uuid }]);
  assert.equal(await client.chessComGameUrl.count({ where: { gameId: created.game.id } }), 1);
});

test('keeps UUID-based deduplication for a second URL and isolates other providers', async () => {
  const entry = archiveGame('second_url', 870004, 40);
  const input = providerGame(entry);
  const gameA = await repository.insertIfAbsent(input);
  const otherProvider = await repository.insertIfAbsent({ ...input, provider: 'other-provider' });
  assert.notEqual(gameA.id, otherProvider.id);
  const urlB = 'https://www.chess.com/game/live/870005';
  assert.deepEqual(await repository.insertIfAbsentWithStatus({ ...input, sourceUrl: urlB }), {
    game: gameA,
    created: false,
  });
  assert.deepEqual(
    await repository.insertIfAbsentWithStatus({
      ...input,
      sourceUrl: urlB,
      externalGameId: `url:${urlB}`,
    }),
    { game: gameA, created: false },
  );
});

test('reports conflicting UUID and URL matches without changing games or linked analyses', async (t) => {
  const username = 'conflicting_identity';
  const first = archiveGame(username, 870006, 40);
  const second = archiveGame(username, 870007, 41);
  const gameA = await repository.insertIfAbsent(providerGame(first));
  const gameB = await repository.insertIfAbsent(providerGame(second, false));
  mockAnalyzer(t);
  const analysis = await analyze(gameB.id, {});

  mockArchives(username, { '2026/11': [{ ...first, url: second.url }] });
  const result = await importGames({ username }, 409);
  assert.equal(result.code, 'game_identity_conflict');
  assert.deepEqual(result.progress.gameIds, []);

  mockArchives(username, { '2026/11': [{ ...first, uuid: second.uuid }] });
  assert.equal((await importGames({ username }, 409)).code, 'game_identity_conflict');
  assert.deepEqual(await repository.findById(gameA.id), gameA);
  assert.deepEqual(await repository.findById(gameB.id), gameB);
  assert.equal((await request(`/analyses/${analysis.id}`)).gameId, gameB.id);
  assert.equal(
    await client.game.count({ where: { provider: 'chess.com', whiteUsername: username } }),
    2,
  );
  await assert.rejects(
    client.game.create({ data: { ...providerGame(first), externalGameId: second.uuid } }),
    { code: 'P2002' },
  );
});

for (const limit of [1, 20]) {
  test(`retains aliases after the selection limit and deduplicates concurrent imports (limit ${limit})`, async () => {
    const username = `aliases_${limit}`;
    const canonical = archiveGame(username, 901000 + limit * 10, 30);
    const alias = {
      ...canonical,
      url: `${canonical.url}9`,
      end_time: canonical.end_time - 4,
      pgn: canonical.pgn + '\n',
    };
    const other = archiveGame(username, 901001 + limit * 10, 28);
    const entries = [canonical, other, alias];
    mockArchives(username, { '2026/11': limit === 1 ? entries : entries.toReversed() });
    const first = await Promise.all([
      importGames({ username, limit }),
      importGames({ username, limit }),
    ]);
    const selected = Math.min(limit, 2);
    assert.deepEqual(
      first.map((entry) => entry.selectedCount),
      [selected, selected],
    );
    assert.equal(
      first.reduce((sum, entry) => sum + entry.importedCount, 0),
      selected,
    );
    assert.deepEqual(first[0].gameIds, first[1].gameIds);
    const [gameId] = first[0].gameIds;
    const urls = await client.chessComGameUrl.findMany({
      where: { gameId },
      orderBy: { url: 'asc' },
    });
    assert.deepEqual(
      urls.map(({ url }) => url),
      [canonical.url, alias.url],
    );
    mockArchives(username, { '2026/11': [{ ...alias, uuid: undefined }] });
    const repeat = await importGames({ username, limit });
    assert.deepEqual(repeat.gameIds, [gameId]);
    assert.equal(repeat.importedCount, 0);
    const stored = await request(`/games/${gameId}`);
    assert.equal(stored.pgn, canonical.pgn);
    assert.equal(stored.sourceUrl, canonical.url);
  });
}

test('rejects a conflicting secondary alias across the complete import path', async () => {
  const username = 'conflicting_secondary_alias';
  const canonical = archiveGame(username, 902001, 30);
  const other = archiveGame(username, 902002, 20);
  mockArchives(username, { '2026/11': [other] });
  const previous = await importGames({ username, limit: 1 });
  mockArchives(username, { '2026/11': [canonical, { ...canonical, url: other.url }] });
  const conflict = await importGames({ username, limit: 1 }, 409);
  assert.equal(conflict.code, 'game_identity_conflict');
  assert.deepEqual(
    await client.chessComGameUrl.findUnique({
      where: { url: other.url },
      select: { gameId: true },
    }),
    {
      gameId: previous.gameIds[0],
    },
  );
  assert.equal(await client.chessComGameUrl.count({ where: { url: canonical.url } }), 0);
});

test('imports one row per archive identity and leaves unfinished games out of PostgreSQL', async () => {
  const username = 'archive_eligibility';
  const first = archiveGame(username, 870008, 40, { pgn: pgn + '\n{Completed. *}\n; note\n' });
  const older = archiveGame(username, 870009, 30);
  const unfinished = archiveGame(username, 870010, 50, { pgn: '1. e4 *' });
  mockArchives(username, { '2026/11': [unfinished, { ...first, uuid: undefined }, first, older] });
  const imported = await importGames({ username, limit: 2 });
  assert.equal(imported.importedCount, 2);
  const rows = await client.game.findMany({
    where: { provider: 'chess.com', whiteUsername: username },
  });
  assert.deepEqual(rows.map(({ externalGameId }) => externalGameId).sort(), [
    first.uuid,
    older.uuid,
  ]);

  const onlyUnfinished = 'only_unfinished';
  mockArchives(onlyUnfinished, {
    '2026/11': [archiveGame(onlyUnfinished, 870011, 50, { pgn: '1. e4 *' })],
  });
  const skipped = await importGames({ username: onlyUnfinished });
  assert.equal(skipped.scanStatus, 'complete');
  assert.equal(skipped.selectedCount, 0);
  assert.equal(await client.game.count({ where: { whiteUsername: onlyUnfinished } }), 0);
});

const migrations = new URL('../prisma/migrations/', import.meta.url);

async function previousSchema(t) {
  const name = 'chessreplay_test_' + randomUUID().replaceAll('-', '');
  await admin.query(`CREATE DATABASE "${name}"`);
  const url = new URL(testDatabaseUrl);
  url.pathname = '/' + name;
  const pgClient = new pg.Client({ connectionString: url.toString() });
  t.after(async () => {
    try {
      await pgClient.end();
    } finally {
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    }
  });
  await pgClient.connect();
  for (const migration of ['20261123000000_add_game', '20261204000000_add_analysis']) {
    await pgClient.query(readFileSync(new URL(`${migration}/migration.sql`, migrations), 'utf8'));
  }
  return pgClient;
}

async function seedPreviousGame(pgClient, provider, externalGameId, sourceUrl) {
  const id = randomUUID();
  await pgClient.query(
    `INSERT INTO "Game" ("id", "provider", "externalGameId", "sourceUrl", "pgn",
    "whiteUsername", "blackUsername", "endedAt", "updatedAt")
    VALUES ($1, $2, $3, $4, $5, 'maple_knight', 'river_bishop', NOW(), NOW())`,
    [id, provider, externalGameId, sourceUrl, pgn],
  );
  return id;
}

function applyIdentityMigration(pgClient) {
  const sql = new URL('20261205000000_chesscom_game_urls/migration.sql', migrations);
  return pgClient.query(readFileSync(sql, 'utf8'));
}

test('backfills Chess.com aliases on the previous schema without changing Game or Analysis rows', async (t) => {
  const previous = await previousSchema(t);
  const sourceUrl = 'https://www.chess.com/game/live/871001';
  const fallback = await seedPreviousGame(previous, 'chess.com', `url:${sourceUrl}`, sourceUrl);
  await seedPreviousGame(previous, 'other-provider', `url:${sourceUrl}`, sourceUrl);
  const uuidUrl = 'https://www.chess.com/game/live/871002';
  const withUuid = await seedPreviousGame(previous, 'chess.com', randomUUID(), uuidUrl);
  await previous.query(
    `INSERT INTO "Analysis" ("id", "gameId", "scope", "fingerprint", "status",
      "contractVersion", "settings", "startedAt", "attemptId", "leaseUntil")
    VALUES ($1, $2, 'BOTH', 'migration-fixture', 'COMPLETED', 1, '{}', NOW(), $3, NOW())`,
    [randomUUID(), fallback, randomUUID()],
  );
  const before = (await previous.query('SELECT * FROM "Game" ORDER BY "id"')).rows;
  const history = (await previous.query('SELECT * FROM "Analysis"')).rows;

  await applyIdentityMigration(previous);
  assert.deepEqual((await previous.query('SELECT * FROM "Game" ORDER BY "id"')).rows, before);
  assert.deepEqual((await previous.query('SELECT * FROM "Analysis"')).rows, history);
  assert.deepEqual((await previous.query('SELECT * FROM "ChessComGameUrl" ORDER BY "url"')).rows, [
    { url: sourceUrl, gameId: fallback },
    { url: uuidUrl, gameId: withUuid },
  ]);
});

test('refuses to migrate historical Chess.com duplicates without deleting or combining existing rows', async (t) => {
  const previous = await previousSchema(t);
  const url = 'https://www.chess.com/game/live/871003';
  const a = await seedPreviousGame(previous, 'chess.com', `url:${url}`, url);
  const b = await seedPreviousGame(previous, 'chess.com', randomUUID(), url);
  const before = (await previous.query('SELECT * FROM "Game" ORDER BY "id"')).rows;
  try {
    await assert.rejects(applyIdentityMigration(previous), (error) => {
      assert.match(error.message, /duplicate canonical URL/);
      assert.ok(error.message.includes(url));
      assert.ok(error.detail.includes(a) && error.detail.includes(b));
      assert.match(error.hint, /linked analyses/);
      return true;
    });
  } finally {
    await previous.query('ROLLBACK');
  }
  assert.deepEqual((await previous.query('SELECT * FROM "Game" ORDER BY "id"')).rows, before);
  assert.equal(
    (await previous.query(`SELECT to_regclass('"ChessComGameUrl"') AS alias_table`)).rows[0]
      .alias_table,
    null,
  );
});

function puzzlePost(path, body = {}, status = 200) {
  return request(path, {
    status,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

async function generatePuzzles(analysisId, body, status = 202) {
  const accepted = await puzzlePost(`/analyses/${analysisId}/puzzles/generate`, body, status);
  if (status !== 202) return accepted;
  assert.equal(accepted.statusUrl, `/puzzle-generations/${accepted.id}`);
  return terminal(accepted.statusUrl);
}

const whitePuzzleCandidate = {
  ...candidate(7),
  moveNumber: 4,
  color: 'white',
  fen: 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4',
  playedMove: 'h5h3',
  bestMove: 'h5f7',
  principalVariation: ['h5f7'],
};

function assessment(mistake, accepted = [mistake.bestMove]) {
  const lines = [
    {
      move: mistake.bestMove,
      evaluation: mistake.bestEvaluation,
      variation: mistake.principalVariation,
    },
    {
      move: mistake.playedMove,
      evaluation: mistake.playedEvaluation,
      variation: [mistake.playedMove],
    },
  ];
  return { ...mistake, training: { lines, accepted_moves: accepted } };
}

async function puzzleAnalysis(t, key, mistakes = [assessment(candidate())]) {
  const stored = await repository.insertIfAbsent(game(key));
  mockAnalyzer(t, async () => ({ engineVersion: 'Stockfish fixture', positions: 4, mistakes }));
  const analysis = await analyze(stored.id, {});
  t.mock.method(workerAnalyzer, 'puzzle', async () => ({ version: 1, legal: true }));
  assert.equal(analysis.status, 'COMPLETED');
  return { stored, analysis };
}

test('generation history retains an older full operation within its 20-entry limit', async (t) => {
  const { analysis } = await puzzleAnalysis(t, 'generation-history-limit');
  await stopWorker();
  try {
    const base = Date.parse('2026-01-01T00:00:00Z');
    const ids = Array.from({ length: 22 }, () => randomUUID());
    await client.backgroundOperation.createMany({
      data: ids.map((id, index) => ({
        id,
        analysisId: analysis.id,
        kind: 'GENERATION',
        revision: 'test',
        status: 'COMPLETED',
        completedAt: new Date(base + index * 1000),
        afterPly: index,
        lastPly: index,
        limit: index === 0 ? 0 : 1,
        createdAt: new Date(base + index * 1000),
      })),
    });
    const history = await request(`/analyses/${analysis.id}/puzzle-generations`);
    assert.equal(history.length, 20);
    assert.deepEqual(
      history.map(({ id }) => id),
      [...ids.slice(3).reverse(), ids[0]],
    );
    assert.equal(history.at(-1).limit, 0);
    assert.equal(history.at(-1).afterPly, 0);
  } finally {
    await startWorker();
  }
});

test('generation detail, history, and repeat registration share a consistent snapshot', async (t) => {
  const { analysis } = await puzzleAnalysis(t, 'generation-snapshot');
  const writer = new pg.Client({
    connectionString: databaseUrl.toString(),
    connectionTimeoutMillis: 2_000,
  });
  const path = `/analyses/${analysis.id}/puzzles/generate`;
  const history = `/analyses/${analysis.id}/puzzle-generations`;
  const puzzleId = randomUUID();
  await stopWorker();
  let pending;
  try {
    const initial = await puzzlePost(path, { limit: 1 }, 202);
    await writer.connect();
    const {
      rows: [{ pid }],
    } = await writer.query('SELECT pg_backend_pid() AS pid');
    await writer.query('BEGIN');
    await writer.query('LOCK TABLE "GenerationItem" IN ACCESS EXCLUSIVE MODE');
    pending = Promise.allSettled([
      request(initial.statusUrl),
      request(history).then(([row]) => row),
      puzzlePost(path, { limit: 1 }, 202),
    ]);
    await until(
      async () => {
        const { rowCount } = await admin.query(
          `SELECT pid FROM pg_stat_activity
         WHERE datname = $1 AND state = 'active' AND query LIKE '%"GenerationItem"%'
           AND $2::integer = ANY(pg_blocking_pids(pid))`,
          [databaseName, pid],
        );
        return rowCount === 3;
      },
      'Expected all three operation reads to wait for the generation items',
      1_200,
    );
    await writer.query(
      `UPDATE "BackgroundOperation"
       SET status = 'COMPLETED', "totalCount" = 1, "nextAfterPly" = 6,
           "lastPly" = 6, "completedAt" = CURRENT_TIMESTAMP
       WHERE id = $1`,
      [initial.id],
    );
    await writer.query(
      `INSERT INTO "GenerationItem" ("operationId", ply, outcome, "puzzleId") VALUES ($1, 6, 'CREATED', $2)`,
      [initial.id, puzzleId],
    );
    await writer.query('COMMIT');
    const fields = ({
      id,
      status,
      totalCount,
      processedCount,
      createdCount,
      nextAfterPly,
      puzzleIds,
    }) => ({ id, status, totalCount, processedCount, createdCount, nextAfterPly, puzzleIds });
    for (const result of await pending) {
      if (result.status === 'rejected') throw result.reason;
      assert.deepEqual(fields(result.value), fields(initial));
    }
    const complete = {
      id: initial.id,
      status: 'COMPLETED',
      totalCount: 1,
      processedCount: 1,
      createdCount: 1,
      nextAfterPly: 6,
      puzzleIds: [puzzleId],
    };
    assert.deepEqual(fields(await request(initial.statusUrl)), complete);
    assert.deepEqual(fields((await request(history))[0]), complete);
    assert.deepEqual(fields(await puzzlePost(path, { limit: 1 }, 202)), complete);
  } finally {
    try {
      await writer.end();
    } finally {
      await pending;
      await startWorker();
    }
  }
});

test('creates exactly one exercise per candidate using saved results, including review', async (t) => {
  const { analysis } = await puzzleAnalysis(t, 'exercise-outcomes', [
    assessment(candidate()),
    assessment(whitePuzzleCandidate, []),
  ]);
  const validation = t.mock.method(workerAnalyzer, 'puzzle', async () => ({
    version: 1,
    legal: true,
  }));

  const first = await generatePuzzles(analysis.id, { limit: 1 });
  assert.equal(first.createdCount, 1);
  assert.equal(first.reviewCount, 0);
  assert.equal(first.nextAfterPly, 6);
  const second = await generatePuzzles(analysis.id, { afterPly: first.nextAfterPly });
  assert.equal(second.createdCount, 1);
  assert.equal(second.reviewCount, 1);
  assert.equal(second.nextAfterPly, null);
  const repeated = await generatePuzzles(analysis.id);
  assert.deepEqual(repeated.puzzleIds, [...first.puzzleIds, ...second.puzzleIds]);
  assert.equal(repeated.createdCount, 0);
  assert.equal(repeated.existingCount, 2);
  assert.equal(repeated.processedCount, 2);
  assert.equal(repeated.rejectedCount, 0);
  assert.equal(validation.mock.callCount(), 2);

  const [id] = second.puzzleIds;
  assert.equal((await request(`/puzzles/${id}`)).mode, 'review');
  const review = await request(`/puzzles/${id}/review`);
  assert.equal(review.playedMove, whitePuzzleCandidate.playedMove);
  assert.equal(review.lines[0].move, whitePuzzleCandidate.bestMove);
  assert.equal(review.evaluationQuality, 'unverified');
  assert.equal(
    (await puzzlePost(`/puzzles/${id}/check`, { move: 'h5f7' }, 409)).code,
    'review_only',
  );
  await request(`/puzzles/${first.puzzleIds[0]}/review`, { status: 404 });
});

test('legacy analyses materialize a review without guessing acceptable alternatives', async (t) => {
  const { analysis } = await puzzleAnalysis(t, 'exercise-legacy', [whitePuzzleCandidate]);
  const {
    puzzleIds: [id],
    reviewCount,
  } = await generatePuzzles(analysis.id);
  assert.equal(reviewCount, 1);
  const review = await request(`/puzzles/${id}/review`);
  assert.deepEqual(
    review.lines.map((line) => line.move),
    ['h5f7', 'h5h3'],
  );
});

test('rejects invalid puzzle inputs and rejects generation for missing or incomplete analyses', async (t) => {
  for (const body of [
    [],
    { limit: 11 },
    { afterPly: -1 },
    { minMarginCp: '75' },
    { minImprovementCp: 0 },
  ]) {
    assert.equal((await generatePuzzles(randomUUID(), body, 400)).code, 'invalid_input');
  }
  assert.equal((await generatePuzzles('invalid-id', {}, 400)).code, 'invalid_input');
  assert.equal((await generatePuzzles(randomUUID(), {}, 404)).code, 'analysis_not_found');
  const stored = await repository.insertIfAbsent(game('puzzle-incomplete'));
  mockAnalyzer(t, async () => {
    throw new AnalyzerError('analyzer_failed');
  });
  const failed = await analyze(stored.id, {});
  assert.equal((await generatePuzzles(failed.id, {}, 409)).code, 'analysis_not_completed');
});

test('concurrent generation returns one exercise and cascades with the source game', async (t) => {
  const { stored, analysis } = await puzzleAnalysis(t, 'exercise-concurrent');
  const [a, b] = await Promise.all([generatePuzzles(analysis.id), generatePuzzles(analysis.id)]);
  assert.deepEqual(a.puzzleIds, b.puzzleIds);
  assert.equal(a.id, b.id);
  assert.equal(a.createdCount, 1);
  assert.equal(a.existingCount, 0);
  assert.equal(await client.puzzle.count({ where: { mistake: { analysisId: analysis.id } } }), 1);
  await client.game.delete({ where: { id: stored.id } });
  assert.equal(await client.puzzle.findUnique({ where: { id: a.puzzleIds[0] } }), null);
});

test('preserves partial generation progress on a database failure and retries safely', async (t) => {
  const { analysis } = await puzzleAnalysis(t, 'exercise-partial', [
    assessment(candidate()),
    assessment(whitePuzzleCandidate),
  ]);
  const repo = workerContext.get(PuzzlesRepository);
  const materialize = repo.materialize.bind(repo);
  const failed = t.mock.method(repo, 'materialize', async (tx, mistake, answer) => {
    if (mistake.color === 'WHITE') throw new Error('private connection string');
    return materialize(tx, mistake, answer);
  });
  const response = await generatePuzzles(analysis.id, {});
  assert.equal(response.status, 'FAILED');
  assert.equal(response.failureCode, 'database_error');
  assert.equal(response.processedCount, 1);
  assert.equal(response.createdCount, 1);
  assert.doesNotMatch(JSON.stringify(response), /private connection string|stack/);
  failed.mock.restore();
  await puzzlePost(`/puzzle-generations/${response.id}/retry`, {}, 202);
  const retried = await terminal(`/puzzle-generations/${response.id}`);
  assert.equal(retried.createdCount, 2);
  assert.equal(retried.existingCount, 0);
  assert.equal(retried.attempts, 1);
});

test('dashboard summary matches paginated game and exercise visibility for different players', async (t) => {
  const { analysis } = await puzzleAnalysis(t, 'dashboard-summary', [
    assessment(candidate()),
    assessment(whitePuzzleCandidate, []),
  ]);
  await generatePuzzles(analysis.id);
  async function countPages(path, key) {
    let cursor;
    let count = 0;
    do {
      const page = await request(path + (cursor ? `&cursor=${cursor}` : ''));
      count += page[key].length;
      cursor = page.nextCursor;
    } while (cursor);
    return count;
  }
  for (const username of ['MAPLE_KNIGHT', 'river_bishop', 'nobody_dashboard']) {
    const encoded = encodeURIComponent(username);
    const summary = await request(`/dashboard/summary?username=${encoded}`);
    assert.deepEqual(summary, {
      games: await countPages(`/games?username=${encoded}&limit=1`, 'games'),
      puzzles: await countPages(`/puzzles?username=${encoded}&limit=1`, 'puzzles'),
    });
    if (username === 'nobody_dashboard') assert.deepEqual(summary, { games: 0, puzzles: 0 });
  }
  assert.equal(
    (await request('/dashboard/summary?username=!', { status: 400 })).code,
    'invalid_input',
  );
  assert.equal((await request('/dashboard/summary', { status: 400 })).code, 'invalid_input');
});

test('dashboard summary returns a sanitized database failure', async (t) => {
  const dashboard = app.get(DashboardRepository);
  t.mock.method(dashboard, 'summary', async () => {
    throw new Error('private database details');
  });
  const result = await request('/dashboard/summary?username=hikaru', { status: 503 });
  assert.deepEqual(result, { code: 'database_error', message: 'Could not read dashboard summary' });
});

test('lists and filters exercise modes by game and the player to move without leaking solutions', async (t) => {
  const { stored, analysis } = await puzzleAnalysis(t, 'exercise-list', [
    assessment(candidate()),
    assessment(whitePuzzleCandidate, []),
  ]);
  const generated = await generatePuzzles(analysis.id);
  const base = `/puzzles?gameId=${stored.id}`;
  const first = await request(base + '&limit=1');
  const last = await request(base + '&limit=1&cursor=' + first.nextCursor);
  assert.equal(first.puzzles[0].id, first.nextCursor);
  assert.equal(last.nextCursor, null);
  assert.deepEqual([first.puzzles[0].id, last.puzzles[0].id], [...generated.puzzleIds].sort());
  for (const [username, expectedColor, mode] of [
    ['MAPLE_KNIGHT', 'WHITE', 'review'],
    ['RiVeR_BiShOp', 'BLACK', 'solve'],
  ]) {
    const {
      puzzles: [puzzle, ...others],
    } = await request(base + '&username=' + username);
    assert.deepEqual(others, []);
    assert.equal(puzzle.color, expectedColor);
    assert.equal(puzzle.mode, mode);
    assert.equal(puzzle.playerUsername, username.toLowerCase());
    assert.equal(puzzle.gameId, stored.id);
    assert.deepEqual(Object.keys(puzzle).sort(), [
      'color',
      'createdAt',
      'gameId',
      'id',
      'initialFen',
      'mode',
      'moveNumber',
      'playerUsername',
      'ply',
    ]);
    assert.deepEqual(await request(`/puzzles/${puzzle.id}`), puzzle);
  }
  assert.deepEqual(await request(base + '&username=someone_else'), {
    puzzles: [],
    nextCursor: null,
  });
  const review = await request(base + '&mode=review&limit=1');
  assert.deepEqual(
    review.puzzles.map(({ mode }) => mode),
    ['review'],
  );
  assert.equal(review.nextCursor, null);
  assert.deepEqual(await request(base + '&mode=review&username=river_bishop'), {
    puzzles: [],
    nextCursor: null,
  });
  assert.equal((await request(base + '&mode=invalid', { status: 400 })).code, 'invalid_input');
  assert.equal((await request('/puzzles?cursor=invalid', { status: 400 })).code, 'invalid_input');
  assert.equal(
    (await request(`/puzzles/${randomUUID()}`, { status: 404 })).code,
    'puzzle_not_found',
  );
});

test('accepts multiple saved answers and distinguishes played, unassessed and illegal moves', async (t) => {
  const mistake = assessment(whitePuzzleCandidate, ['h5f7', 'h5g6']);
  mistake.training.lines.push({
    move: 'h5g6',
    evaluation: { kind: 'cp', value: 330, winning: null },
    variation: ['h5g6'],
  });
  const { analysis } = await puzzleAnalysis(t, 'exercise-check', [mistake]);
  const verify = t.mock.method(analyzer, 'puzzle', async (input, _signal, target) => {
    assert.equal(target, undefined);
    assert.equal(input.operation, 'check_move');
    return { version: 1, legal: input.move !== 'h5h1' };
  });
  const {
    puzzleIds: [id],
  } = await generatePuzzles(analysis.id);
  const path = `/puzzles/${id}/check`;
  assert.deepEqual(await puzzlePost(path, { move: 'h5f7' }), { correct: true, outcome: 'correct' });
  assert.deepEqual(await puzzlePost(path, { move: 'h5g6' }), { correct: true, outcome: 'correct' });
  assert.deepEqual(await puzzlePost(path, { move: 'h5h3' }), {
    correct: false,
    outcome: 'incorrect',
  });
  assert.deepEqual(await puzzlePost(path, { move: 'h5e2' }), {
    correct: false,
    outcome: 'unrated',
  });
  assert.equal((await puzzlePost(path, { move: 'h5h1' }, 422)).code, 'illegal_move');
  assert.equal((await puzzlePost(path, { move: 'Qxf7#' }, 400)).code, 'invalid_input');
  assert.equal(
    (await puzzlePost(`/puzzles/${randomUUID()}/check`, { move: 'h5f7' }, 404)).code,
    'puzzle_not_found',
  );
  assert.equal(verify.mock.callCount(), 5);
});

test('upgrades a populated previous puzzle schema while preserving historical rows', async (t) => {
  const prior = await previousSchema(t);
  await applyIdentityMigration(prior);
  await prior.query(
    readFileSync(new URL('20261205010000_add_puzzles/migration.sql', migrations), 'utf8'),
  );
  const gameId = await seedPreviousGame(
    prior,
    'fixture',
    'old-exercise',
    'https://example.test/old-exercise',
  );
  const analysisId = randomUUID();
  await prior.query(
    `INSERT INTO "Analysis" ("id", "gameId", "scope", "fingerprint", "status",
      "contractVersion", "settings", "startedAt", "attemptId", "leaseUntil")
    VALUES ($1, $2, 'BLACK', 'old-analysis', 'COMPLETED', 1, '{}', NOW(), $3, NOW())`,
    [analysisId, gameId, randomUUID()],
  );
  const mistakeId = randomUUID();
  const puzzleId = randomUUID();
  const fixture = candidate();
  await prior.query(
    `INSERT INTO "Mistake" ("id", "analysisId", "ply", "moveNumber", "color", "fen",
      "playedMove", "bestMove", "bestEvaluation", "playedEvaluation", "principalVariation")
    VALUES ($1, $2, $3, $4, 'BLACK', $5, $6, $7, $8, $9, $10)`,
    [
      mistakeId,
      analysisId,
      fixture.ply,
      fixture.moveNumber,
      fixture.fen,
      fixture.playedMove,
      fixture.bestMove,
      fixture.bestEvaluation,
      fixture.playedEvaluation,
      fixture.principalVariation,
    ],
  );
  await prior.query(
    `INSERT INTO "Puzzle" ("id", "mistakeId", "fingerprint", "status", "initialFen",
      "color", "playedMove", "solution", "settings", "engineVersion", "attemptId", "leaseUntil")
    VALUES ($1, $2, 'old', 'READY', $3, 'BLACK', $4, $5, '{}', 'Stockfish fixture', $6, NOW())`,
    [puzzleId, mistakeId, fixture.fen, fixture.playedMove, fixture.bestMove, randomUUID()],
  );
  const before = (await prior.query('SELECT * FROM "Puzzle"')).rows;
  await prior.query(
    readFileSync(
      new URL('20261206000000_add_training_assessments/migration.sql', migrations),
      'utf8',
    ),
  );
  assert.deepEqual((await prior.query('SELECT * FROM "Puzzle"')).rows, before);
  assert.equal((await prior.query('SELECT "training" FROM "Mistake"')).rows[0].training, null);
  await assert.rejects(
    prior.query('UPDATE "Puzzle" SET "status" = \'REVIEW\''),
    /Puzzle_outcome_check/,
  );
  await prior.query('UPDATE "Puzzle" SET "status" = \'REVIEW\', "solution" = NULL');
});

async function learner(username = 'maple_knight', browserId = randomUUID()) {
  return puzzlePost('/learners', { username, browserId });
}

function trainingGet(path, learnerId, options = {}) {
  const { status, ...query } = options;
  return request(`/training/${path}?${new URLSearchParams({ learnerId, ...query })}`, { status });
}

function trainingSubmit(learnerId, puzzleId, inputs = {}, status = 200) {
  return puzzlePost(
    '/training/attempts',
    {
      learnerId,
      puzzleId,
      move: 'h5f7',
      cycleId: null,
      idempotencyKey: randomUUID(),
      ...inputs,
    },
    status,
  );
}

function trainingTime(t) {
  const clock = app.get(TrainingClock);
  let current = new Date('2026-12-31T23:59:00Z');
  t.mock.method(clock, 'now', () => current);
  return (time) => {
    current = new Date(time);
  };
}

async function trainingPuzzleFixture(t, key) {
  const { analysis } = await puzzleAnalysis(t, key, [
    assessment(candidate()),
    assessment(whitePuzzleCandidate),
    assessment({ ...whitePuzzleCandidate, ply: 9 }, []),
  ]);
  const {
    puzzleIds: [black, white, review],
  } = await generatePuzzles(analysis.id);
  t.mock.method(analyzer, 'puzzle', async ({ move }) => ({ version: 1, legal: move !== 'h5h1' }));
  return { white, black, review };
}

test('reuses normalized learner profiles, isolates identities, and filters sides and review-only puzzles', async (t) => {
  const { white, black, review } = await trainingPuzzleFixture(t, 'training-identity');
  const browserId = randomUUID();
  const a = await learner(' MAPLE_KNIGHT ', browserId);
  assert.deepEqual(await learner('maple_knight', browserId), a);
  const b = await learner('river_bishop', browserId);
  const otherBrowser = await learner();
  assert.notEqual(a.id, b.id);
  assert.notEqual(a.id, otherBrowser.id);
  const whitePage = await trainingGet('queue', a.id, { limit: '50' });
  assert.ok(whitePage.puzzles.some((p) => p.id === white && p.availability === 'new'));
  assert.ok(whitePage.puzzles.every((p) => p.id !== black && p.id !== review));
  assert.ok(
    (await trainingGet('queue', b.id, { limit: '50' })).puzzles.some((p) => p.id === black),
  );
  const publicPuzzle = whitePage.puzzles.find((p) => p.id === white);
  for (const field of ['solution', 'playedMove', 'principalVariation', 'training'])
    assert.equal(field in publicPuzzle, false);
  assert.equal((await trainingSubmit(a.id, black, {}, 404)).code, 'puzzle_not_found');
  assert.equal((await trainingSubmit(a.id, review, {}, 404)).code, 'puzzle_not_found');
  assert.equal((await trainingSubmit(a.id, randomUUID(), {}, 404)).code, 'puzzle_not_found');
  assert.equal((await trainingSubmit(randomUUID(), white, {}, 404)).code, 'learner_not_found');
  assert.equal(
    (await trainingGet('queue', randomUUID(), { status: 404 })).code,
    'learner_not_found',
  );
  await trainingSubmit(a.id, white);
  assert.equal((await trainingGet('progress', a.id)).totalAttempts, 1);
  assert.equal((await trainingGet('progress', otherBrowser.id)).totalAttempts, 0);
});

test('persists attempts and advances deterministically through due, scheduled and mastered', async (t) => {
  const setTime = trainingTime(t);
  const { white } = await trainingPuzzleFixture(t, 'training-lifecycle');
  const { white: nextPuzzle } = await trainingPuzzleFixture(t, 'training-lifecycle-next');
  const profile = await learner();
  assert.equal(
    (await trainingSubmit(profile.id, white, { move: 'invalid' }, 400)).code,
    'invalid_input',
  );
  assert.equal(
    (await trainingSubmit(profile.id, white, { move: 'h5h1' }, 422)).code,
    'illegal_move',
  );
  assert.equal((await trainingGet('history', profile.id)).attempts.length, 0);

  const firstKey = randomUUID();
  const wrong = await trainingSubmit(profile.id, white, { move: 'h5h3', idempotencyKey: firstKey });
  assert.equal(wrong.outcome, 'INCORRECT');
  assert.equal(wrong.stage, 0);
  assert.equal(wrong.status, 'due');
  assert.equal(wrong.nextReviewAt, '2026-12-31T23:59:00.000Z');
  assert.deepEqual(
    await trainingSubmit(profile.id, white, { move: 'h5h3', idempotencyKey: firstKey }),
    wrong,
  );
  assert.equal(
    (await trainingSubmit(profile.id, white, { idempotencyKey: firstKey }, 409)).code,
    'idempotency_conflict',
  );
  const earlyPage = await trainingGet('queue', profile.id, { limit: '1' });
  assert.equal(earlyPage.puzzles[0].id, white);
  assert.equal(earlyPage.puzzles[0].availability, 'due');
  const laterPage = await trainingGet('queue', profile.id, {
    limit: '1',
    cursor: earlyPage.nextCursor,
  });
  assert.ok(laterPage.puzzles.some((p) => p.id !== white));
  assert.equal(laterPage.puzzles[0].availability, 'new');
  const dueStats = await trainingGet('progress', profile.id);
  assert.equal(dueStats.totalAttempts, 1);
  assert.equal(dueStats.duePuzzles, 1);
  assert.equal(dueStats.newPuzzles, dueStats.totalPuzzles - 1);
  assert.equal(dueStats.availablePuzzles, dueStats.totalPuzzles);

  const first = await trainingSubmit(profile.id, white, { cycleId: wrong.cycleId });
  assert.equal(first.nextReviewAt, '2027-01-01T23:59:00.000Z');
  assert.equal(
    (await trainingSubmit(profile.id, white, { cycleId: first.cycleId }, 409)).code,
    'review_not_due',
  );
  const practice = await puzzlePost(`/puzzles/${white}/check`, { move: 'h5f7' });
  assert.equal(practice.correct, true);
  const scheduledStats = await trainingGet('progress', profile.id);
  assert.equal(scheduledStats.totalAttempts, 2);
  assert.equal(scheduledStats.duePuzzles, 0);
  assert.equal(scheduledStats.scheduledPuzzles, 1);
  assert.equal(scheduledStats.availablePuzzles, dueStats.newPuzzles);
  assert.ok(
    (await trainingGet('queue', profile.id, { limit: '50' })).puzzles.every((p) => p.id !== white),
  );
  setTime(first.nextReviewAt);
  const second = await trainingSubmit(profile.id, white, { cycleId: first.cycleId });
  assert.equal(second.nextReviewAt, '2027-01-04T23:59:00.000Z');
  setTime(second.nextReviewAt);
  const third = await trainingSubmit(profile.id, white, { cycleId: second.cycleId });
  assert.equal(third.nextReviewAt, '2027-01-11T23:59:00.000Z');
  setTime(third.nextReviewAt);
  const fourth = await trainingSubmit(profile.id, white, { cycleId: third.cycleId });
  assert.equal(fourth.stage, 4);
  assert.equal(fourth.status, 'mastered');
  assert.equal(fourth.nextReviewAt, null);
  assert.equal(
    (await trainingSubmit(profile.id, white, { cycleId: fourth.cycleId }, 409)).code,
    'review_not_due',
  );
  assert.ok(
    (await trainingGet('queue', profile.id, { limit: '50' })).puzzles.every((p) => p.id !== white),
  );
  const stats = await trainingGet('progress', profile.id);
  assert.equal(stats.masteredPuzzles, 1);
  assert.equal(stats.duePuzzles, 0);
  assert.equal(stats.scheduledPuzzles, 0);
  assert.equal(stats.newPuzzles, dueStats.newPuzzles);
  assert.equal(stats.availablePuzzles, stats.newPuzzles);
  assert.equal(stats.totalAttempts, 5);
  assert.equal(stats.incorrectAttempts, 1);
  assert.equal(stats.correctAttempts, 4);
  assert.equal(stats.accuracy, 0.8);
  assert.ok(
    (await trainingGet('queue', profile.id, { limit: '50' })).puzzles.some(
      (p) => p.id === nextPuzzle,
    ),
  );
  const history = await trainingGet('history', profile.id, { limit: '1' });
  assert.equal(history.attempts[0].id, fourth.id);
  assert.equal(history.attempts[0].move, 'h5f7');
  assert.equal(history.attempts[0].ply, whitePuzzleCandidate.ply);
  assert.equal(
    (await trainingGet('history', profile.id, { limit: '1', cursor: history.nextCursor }))
      .attempts[0].id,
    third.id,
  );
  assert.deepEqual(
    await trainingSubmit(profile.id, white, { move: 'h5h3', idempotencyKey: firstKey }),
    wrong,
  );
});

test('concurrent correct attempts advance only once and a retry returns the saved response', async (t) => {
  trainingTime(t);
  const { white } = await trainingPuzzleFixture(t, 'training-concurrent');
  const profile = await learner();
  const idempotencyKey = randomUUID();
  const attempts = await Promise.all(
    ['a', 'b', 'c'].map((entry) =>
      httpFetch(apiUrl + '/training/attempts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          learnerId: profile.id,
          puzzleId: white,
          cycleId: null,
          move: 'h5f7',
          idempotencyKey: entry === 'c' ? randomUUID() : idempotencyKey,
        }),
      }),
    ),
  );
  const replies = await Promise.all(
    attempts.map(async (response) => ({ status: response.status, data: await response.json() })),
  );
  // Either key may win the row lock, but no second cycle can be completed.
  const successes = replies.filter((reply) => reply.status === 200);
  assert.ok(successes.length >= 1);
  for (const result of successes) assert.deepEqual(result.data, successes[0].data);
  for (const result of replies.filter((reply) => reply.status !== 200)) {
    assert.equal(result.status, 409);
    assert.equal(result.data.code, 'stale_cycle');
  }
  assert.equal(
    (await client.puzzleReview.findFirstOrThrow({ where: { learnerId: profile.id } })).stage,
    1,
  );
  assert.equal(await client.puzzleAttempt.count({ where: { learnerId: profile.id } }), 1);
});

test('a failed review write rolls back its attempt; an unrated move does not count as a mistake', async (t) => {
  trainingTime(t);
  const { white } = await trainingPuzzleFixture(t, 'training-rollback');
  const profile = await learner();
  // Fault injection at the second write verifies rollback in PostgreSQL.
  await client.$executeRawUnsafe(`
    CREATE FUNCTION fail_training_review() RETURNS trigger LANGUAGE plpgsql AS
    $$ BEGIN RAISE EXCEPTION 'fixture review write failure'; END; $$`);
  try {
    await client.$executeRawUnsafe(
      'CREATE TRIGGER fail_training_review BEFORE INSERT ON "PuzzleReview" FOR EACH ROW EXECUTE FUNCTION fail_training_review()',
    );
    const failed = await trainingSubmit(profile.id, white, {}, 503);
    assert.equal(failed.code, 'database_error');
    assert.doesNotMatch(JSON.stringify(failed), /fixture review/);
    assert.equal(await client.puzzleAttempt.count({ where: { learnerId: profile.id } }), 0);
    assert.equal(await client.puzzleReview.count({ where: { learnerId: profile.id } }), 0);
  } finally {
    await client.$executeRawUnsafe('DROP FUNCTION fail_training_review() CASCADE');
  }
  const attempt = await trainingSubmit(profile.id, white, { move: 'h5g6' });
  assert.equal(attempt.outcome, 'UNRATED');
  assert.equal(attempt.stage, 0);
  const progress = await trainingGet('progress', profile.id);
  assert.equal(progress.totalAttempts, 1);
  assert.equal(progress.incorrectAttempts, 0);
  assert.equal(progress.accuracy, null);
});

test(
  'registers during a Redis outage and republishes safely when Redis returns',
  { timeout: 15_000 },
  async (t) => {
    await stopWorker();
    const sockets = new Set();
    let online = false;
    const proxy = createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => socket.destroy());
      if (!online) {
        socket.destroy();
        return;
      }
      const upstream = createConnection({ host: '127.0.0.1', port: 56379 });
      upstream.on('error', () => socket.destroy());
      socket.on('close', () => upstream.destroy());
      socket.pipe(upstream).pipe(socket);
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    try {
      await startWorker({ REDIS_URL: `redis://127.0.0.1:${proxy.address().port}` });
      const { call } = mockAnalyzer(t);
      const stored = await repository.insertIfAbsent(game('redis-outage'));
      const accepted = await registerAnalysis(stored.id, {});
      assert.equal(accepted.status, 'QUEUED');
      assert.equal((await request(accepted.statusUrl)).status, 'QUEUED');
      assert.equal(call.mock.callCount(), 0);
      const row = await client.backgroundOperation.findFirstOrThrow({
        where: { analysisId: accepted.id },
      });

      online = true;
      assert.equal((await terminal(accepted.statusUrl)).mistakeCount, 1);
      assert.equal(call.mock.callCount(), 1);
      const second = await makeWorker();
      t.mock.method(second.analyzer, 'prepare', async () => ({
        executable: '/stockfish',
        identity: 'second-worker',
      }));
      const secondAnalyzer = t.mock.method(second.analyzer, 'run', async () => ({
        positions: 3,
        engineVersion: 'Stockfish fixture',
        mistakes: [candidate()],
      }));
      second.instance.start();
      try {
        await withTestQueue('game-analysis', async (queue) => {
          const payload = { version: 1, operationId: row.id, delivery: row.delivery };
          const options = { jobId: jobId(payload) };
          await Promise.all([
            queue.add('execute', payload, options),
            queue.add('execute', payload, options),
          ]);
          assert.equal((await terminal(accepted.statusUrl)).mistakeCount, 1);
          const job = await until(async () => {
            const value = await queue.getJob(options.jobId);
            return value && (await value.getState()) === 'completed' && value;
          }, 'BullMQ did not acknowledge the operation');
          await job.retry('completed');
          await until(
            async () => (await job.getState()) === 'completed',
            'Redis did not deliver the duplicate',
          );
          assert.equal(call.mock.callCount() + secondAnalyzer.mock.callCount(), 1);
        });
      } finally {
        await second.instance.stop();
        await second.context.close();
      }
    } finally {
      await stopWorker();
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => proxy.close(resolve));
      await startWorker();
    }
  },
);

function childWorker(mode) {
  const child = fork(new URL('./fixtures/background-worker-process.js', import.meta.url), [mode], {
    env: { ...process.env, ANALYZER_TIMEOUT_MS: '5000' },
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
  });
  const events = new Set();
  child.on('message', (message) => events.add(message));
  child.on('error', (error) => events.add(error));
  return { child, events };
}

async function signalChild(child, signal) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill(signal);
  const deadline = AbortSignal.timeout(6_000);
  await Promise.race([
    exited,
    once(deadline, 'abort').then(() => {
      child.kill('SIGKILL');
      throw new Error(`Worker did not stop after ${signal}`);
    }),
  ]);
}

test(
  'reclaims a crashed worker and fences redelivery after commit before acknowledgement',
  { timeout: 65_000 },
  async (t) => {
    await stopWorker();
    const children = [];
    try {
      const stranded = await repository.insertIfAbsent(game('crashed-before-commit'));
      const before = childWorker('before-commit');
      children.push(before.child);
      await until(() => before.events.has('ready'), 'Child worker did not start');
      const accepted = await registerAnalysis(stranded.id, {});
      await until(() => before.events.has('running'), 'Child worker did not claim job');
      await signalChild(before.child, 'SIGKILL');
      // Advance the persisted lease boundary without waiting for the production watchdog.
      await client.backgroundOperation.updateMany({
        where: { analysisId: accepted.id, status: 'RUNNING' },
        data: { leaseUntil: new Date(0) },
      });

      const after = childWorker('after-commit');
      children.push(after.child);
      await until(() => after.events.has('ready'), 'Replacement worker did not start');
      await until(() => after.events.has('committed'), 'Replacement worker did not commit');
      assert.equal((await terminal(accepted.statusUrl)).attempts, 2);
      const row = await client.backgroundOperation.findFirstOrThrow({
        where: { analysisId: accepted.id },
      });
      const delivery = jobId({ operationId: row.id, delivery: row.delivery });
      await withTestQueue('game-analysis', async (queue) => {
        const job = await queue.getJob(delivery);
        assert.equal(await job.getState(), 'active');
        await signalChild(after.child, 'SIGKILL');
        await startWorker();
        const { call } = mockAnalyzer(t);
        await until(
          async () => (await job.getState()) === 'completed',
          'Stalled delivery did not get acknowledged',
          30_000,
        );
        assert.equal(call.mock.callCount(), 0);
        assert.equal(await client.mistake.count({ where: { analysisId: accepted.id } }), 1);
        assert.equal((await request(accepted.statusUrl)).attempts, 2);
      });
    } finally {
      for (const child of children) await signalChild(child, 'SIGKILL');
      if (!worker) await startWorker();
    }
  },
);

test(
  'graceful worker shutdown drains one job and leaves the next queued',
  { timeout: 15_000 },
  async (t) => {
    await stopWorker();
    const { child, events } = childWorker('drain');
    try {
      await until(() => events.has('ready'), 'Drain worker did not start');
      const first = await repository.insertIfAbsent(game('graceful-active'));
      const second = await repository.insertIfAbsent(game('graceful-pending'));
      const active = await registerAnalysis(first.id, {});
      await until(() => events.has('running'), 'Drain worker did not claim job');
      const queued = await registerAnalysis(second.id, {});
      const exited = once(child, 'exit');
      child.kill('SIGTERM');
      await until(() => events.has('stopping'), 'Worker did not start shutting down');
      child.send('finish');
      const [exitCode] = await exited;
      assert.equal(exitCode, 0);
      assert.equal((await terminal(active.statusUrl)).status, 'COMPLETED');
      assert.equal((await request(queued.statusUrl)).status, 'QUEUED');
      await startWorker();
      mockAnalyzer(t);
      assert.equal((await terminal(queued.statusUrl)).status, 'COMPLETED');
    } finally {
      await signalChild(child, 'SIGKILL');
      if (!worker) await startWorker();
    }
  },
);

test('automatically retries a transient worker error and counts deliberate chess rejections separately', async (t) => {
  const saved = await repository.insertIfAbsent(game('retry-then-rejection'));
  let executions = 0;
  mockAnalyzer(t, async () => {
    if (++executions === 1) throw new AnalyzerError('analyzer_unavailable');
    return {
      engineVersion: 'Stockfish fixture',
      positions: 4,
      mistakes: [assessment(candidate()), assessment(whitePuzzleCandidate)],
    };
  });
  const queued = await registerAnalysis(saved.id, {});
  const retrying = await until(async () => {
    const row = await request(queued.statusUrl);
    return row.status === 'RETRYING' && row;
  }, 'Transient failure was not observable');
  assert.equal(retrying.attempts, 1);
  assert.equal(retrying.failureCode, 'analyzer_unavailable');
  assert.equal((await terminal(queued.statusUrl)).attempts, 2);
  t.mock.method(workerAnalyzer, 'puzzle', async ({ move }) => ({
    version: 1,
    legal: move === 'h5f7',
  }));
  const generation = await generatePuzzles(queued.id, { all: true });
  assert.equal(generation.status, 'COMPLETED');
  assert.equal(generation.attempts, 1);
  assert.equal(generation.totalCount, 2);
  assert.equal(generation.processedCount, 2);
  assert.equal(generation.createdCount, 1);
  assert.equal(generation.rejectedCount, 1);
  assert.equal(generation.failedCount, 0);
  assert.deepEqual(generation.rejections, [{ ply: 6, reason: 'illegal_saved_answer' }]);
});

test('the total worker slot cap is shared by analysis and generation', async (t) => {
  const { analysis } = await puzzleAnalysis(t, 'shared-slot-generation');
  const stored = await repository.insertIfAbsent(game('shared-slot-analysis'));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  t.mock.method(workerAnalyzer, 'run', async () => {
    entered.resolve();
    await release.promise;
    return { engineVersion: 'Stockfish fixture', positions: 1, mistakes: [] };
  });
  const queued = await registerAnalysis(stored.id, {});
  let generation;
  try {
    await until(
      async () => (await request(queued.statusUrl)).status === 'RUNNING',
      'Analysis was not claimed',
    );
    await entered.promise;
    generation = await puzzlePost(`/analyses/${analysis.id}/puzzles/generate`, { all: true }, 202);
    await withTestQueue('puzzle-generation', async (queue) => {
      const delivery = jobId({ operationId: generation.id, delivery: 0 });
      await until(
        async () => (await queue.getJob(delivery))?.getState().then((state) => state === 'active'),
        'Generation never arrived at the worker',
      );
    });
    assert.equal((await request(generation.statusUrl)).status, 'QUEUED');
  } finally {
    release.resolve();
    await terminal(queued.statusUrl);
    if (generation) assert.equal((await terminal(generation.statusUrl)).createdCount, 1);
  }
});

test('enforces the worker deadline and aborts active work before marking it failed', async (t) => {
  await stopWorker();
  try {
    await startWorker({ ANALYZER_TIMEOUT_MS: '100', JOB_MAX_ATTEMPTS: '1' });
    let aborted = false;
    mockAnalyzer(t, async (_target, _pgn, _scope, _settings, signal) => {
      await once(signal, 'abort');
      aborted = true;
      throw new AnalyzerError('analysis_cancelled');
    });
    const stored = await repository.insertIfAbsent(game('execution-deadline'));
    const result = await analyze(stored.id, {});
    assert.equal(aborted, true);
    assert.equal(result.status, 'FAILED');
    assert.equal(result.failureCode, 'execution_timeout');
    assert.equal(result.attempts, 1);
  } finally {
    await stopWorker();
    await startWorker();
  }
});

function trainingHint(learnerId, puzzleId, level, target = { cycleId: null }, status = 200) {
  return puzzlePost(`/training/puzzles/${puzzleId}/hints`, { learnerId, level, ...target }, status);
}

test('discloses hints progressively, preserves assistance through wrong moves and reload, and starts an independent cycle', async (t) => {
  const setTime = trainingTime(t);
  const { white } = await trainingPuzzleFixture(t, 'progressive-hints');
  const profile = await learner();
  const moves = t.mock.method(analyzer, 'puzzle', async () => ({ version: 1, legal: true }));
  assert.deepEqual(await trainingHint(profile.id, white, 1), {
    level: 1,
    from: 'h5',
    hintLevel: 1,
  });
  setTime('2027-01-01T00:00:00Z');
  assert.deepEqual(await trainingHint(profile.id, white, 1), {
    level: 1,
    from: 'h5',
    hintLevel: 1,
  });
  const firstUsage = await client.puzzleHint.findFirstOrThrow({
    where: { learnerId: profile.id, puzzleId: white },
  });
  assert.equal(firstUsage.pieceAt.toISOString(), '2026-12-31T23:59:00.000Z');
  assert.equal(moves.mock.callCount(), 0);

  const wrong = await trainingSubmit(profile.id, white, { move: 'h5h3' });
  assert.equal(wrong.hintLevel, 1);
  const queued = (await trainingGet('queue', profile.id, { limit: '1' })).puzzles[0];
  assert.equal(queued.id, white);
  assert.equal(queued.hintLevel, 1);
  assert.equal(queued.cycleId, wrong.cycleId);
  for (const field of ['solution', 'from', 'move', 'to', 'explanation'])
    assert.equal(field in queued, false);
  assert.equal(
    (await trainingHint(profile.id, white, 1, { cycleId: null }, 409)).code,
    'stale_cycle',
  );
  const solved = await trainingSubmit(profile.id, white, { cycleId: wrong.cycleId });
  assert.equal(solved.hintLevel, 1);
  assert.equal(solved.stage, 0);
  assert.equal(solved.nextReviewAt, '2027-01-02T00:00:00.000Z');
  assert.equal(
    (await trainingSubmit(profile.id, white, { cycleId: solved.cycleId }, 409)).code,
    'review_not_due',
  );
  assert.equal((await trainingGet('progress', profile.id)).accuracy, null);

  setTime(solved.nextReviewAt);
  const restarted = (await trainingGet('queue', profile.id, { limit: '1' })).puzzles[0];
  assert.equal(restarted.hintLevel, 0);
  const independent = await trainingSubmit(profile.id, white, { cycleId: restarted.cycleId });
  assert.equal(independent.hintLevel, 0);
  assert.equal(independent.stage, 1);
  const progress = await trainingGet('progress', profile.id);
  assert.equal(progress.correctUnassisted, 1);
  assert.equal(progress.correctAssisted, 1);
  assert.equal(progress.incorrectAttempts, 1);
  assert.equal(progress.incorrectUnassisted, 0);
  assert.equal(progress.hintedCycles, 1);
  assert.equal(progress.hintRequests, 1);
  assert.equal(progress.accuracy, 1);
});

test('level 2 resets a raised stage immediately and never invokes the analyzer', async (t) => {
  const setTime = trainingTime(t);
  const { white } = await trainingPuzzleFixture(t, 'reveal-move');
  const profile = await learner();
  const completed = await trainingSubmit(profile.id, white);
  assert.equal(completed.stage, 1);
  setTime(completed.nextReviewAt);
  const checker = t.mock.method(analyzer, 'puzzle', async () => ({ version: 1, legal: true }));
  const hints = await Promise.all(
    Array.from({ length: 3 }, () =>
      trainingHint(profile.id, white, 2, { cycleId: completed.cycleId }),
    ),
  );
  assert.deepEqual(
    hints,
    Array(3).fill({ level: 2, move: 'h5f7', from: 'h5', to: 'f7', promotion: null, hintLevel: 2 }),
  );
  assert.equal(checker.mock.callCount(), 0);
  const queue = await trainingGet('queue', profile.id, { limit: '1' });
  assert.equal(queue.puzzles[0].stage, 0);
  assert.equal(queue.puzzles[0].hintLevel, 2);
  assert.equal((await trainingGet('progress', profile.id)).hintRequests, 1);
});

test('uses the stored promotion and one canonical accepted move even with multiple answers', async (t) => {
  const original = {
    ...whitePuzzleCandidate,
    ply: 1,
    moveNumber: 1,
    fen: '7k/P7/8/8/8/8/8/K7 w - - 0 1',
    playedMove: 'a7a8n',
    bestMove: 'a7a8q',
    principalVariation: ['a7a8q'],
  };
  const supported = assessment(original, ['a7a8r', 'a7a8q']);
  supported.training.lines.push({
    move: 'a7a8r',
    variation: ['a7a8r'],
    evaluation: original.bestEvaluation,
  });
  const { analysis } = await puzzleAnalysis(t, 'hint-promotion', [supported]);
  const {
    puzzleIds: [id],
  } = await generatePuzzles(analysis.id);
  const profile = await learner();
  const hint = await trainingHint(profile.id, id, 2);
  assert.deepEqual(hint, {
    level: 2,
    from: 'a7',
    to: 'a8',
    move: 'a7a8q',
    promotion: 'q',
    hintLevel: 2,
  });
  const checked = await trainingSubmit(profile.id, id, { move: 'a7a8r' });
  assert.ok(checked.correct);
  assert.equal(checked.hintLevel, 2);
});

test('explains saved moves with real python-chess and never downgrades an independently solved attempt', async (t) => {
  const setTime = trainingTime(t);
  const { white, black } = await trainingPuzzleFixture(t, 'explain-saved-facts');
  const python = PythonAnalyzer.prototype.puzzle.bind(analyzer);
  t.mock.method(analyzer, 'puzzle', python);
  const profile = await learner();
  const solved = await trainingSubmit(profile.id, white);
  const after = await trainingHint(profile.id, white, 3, { attemptId: solved.id });
  assert.equal(after.hintLevel, 0);
  assert.equal(after.explanation.solution.san, 'Qxf7#');
  assert.equal(after.explanation.played.san, 'Qh3');
  assert.equal((await trainingGet('progress', profile.id)).hintedCycles, 0);
  assert.equal((await trainingGet('history', profile.id)).attempts[0].hintLevel, 0);
  setTime(new Date(Date.parse(solved.nextReviewAt) - 1).toISOString());
  assert.equal((await trainingHint(profile.id, white, 3, { attemptId: solved.id })).hintLevel, 0);
  const other = await learner('river_bishop');
  assert.equal(
    (await trainingHint(other.id, black, 3, { attemptId: solved.id }, 404)).code,
    'attempt_not_found',
  );
  const blackHint = await trainingHint(other.id, black, 3);
  assert.equal(blackHint.hintLevel, 3);
  assert.equal(blackHint.explanation.perspective, 'BLACK');
  assert.equal(blackHint.explanation.solution.san, 'g6');
  assert.match(blackHint.explanation.evaluation, /Black’s perspective.*forced mate in 1/);
  setTime(solved.nextReviewAt);
  const revealing = await trainingHint(profile.id, white, 3, { cycleId: solved.cycleId });
  assert.equal(
    (await trainingHint(profile.id, white, 3, { attemptId: solved.id }, 409)).code,
    'stale_cycle',
  );
  assert.equal(revealing.hintLevel, 3);
  const assisted = await trainingSubmit(profile.id, white, { cycleId: solved.cycleId });
  assert.equal(assisted.hintLevel, 3);
  assert.equal(assisted.stage, 0);
  assert.equal(
    (await trainingHint(profile.id, white, 3, { attemptId: solved.id }, 409)).code,
    'stale_cycle',
  );
});

test('rejects a post-solution explanation when only the due boundary changes during preparation', async (t) => {
  const setTime = trainingTime(t);
  const { white } = await trainingPuzzleFixture(t, 'hint-clock-boundary');
  t.mock.method(analyzer, 'puzzle', PythonAnalyzer.prototype.puzzle.bind(analyzer));
  const profile = await learner();
  const solved = await trainingSubmit(profile.id, white);
  const entered = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const provider = app.get(explanationProvider);
  const explain = provider.explain.bind(provider);
  t.mock.method(provider, 'explain', async (context, signal) => {
    entered.resolve();
    await resume.promise;
    return explain(context, signal);
  });
  const pending = Promise.allSettled([
    trainingHint(profile.id, white, 3, { attemptId: solved.id }, 409),
  ]);
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => assert.fail('Explanation did not start')),
    ]);
    setTime(new Date(Date.parse(solved.nextReviewAt) + 1));
  } finally {
    resume.resolve();
    await pending;
  }
  const [outcome] = await pending;
  if (outcome.status === 'rejected') throw outcome.reason;
  assert.equal(outcome.value.code, 'stale_cycle');
  const progress = await trainingGet('progress', profile.id);
  assert.equal(progress.hintedCycles, 0);
  assert.equal(progress.correctUnassisted, 1);
});

test('rechecks post-solution explanation eligibility under the learner lock after preparation', async (t) => {
  const setTime = trainingTime(t);
  const { white } = await trainingPuzzleFixture(t, 'hint-review-boundary');
  t.mock.method(analyzer, 'puzzle', PythonAnalyzer.prototype.puzzle.bind(analyzer));
  const profile = await learner();
  const first = await trainingSubmit(profile.id, white);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const provider = app.get(explanationProvider);
  const explain = provider.explain.bind(provider);
  const mock = t.mock.method(provider, 'explain', async (context, signal) => {
    entered.resolve();
    await release.promise;
    return explain(context, signal);
  });
  const pending = Promise.allSettled([
    trainingHint(profile.id, white, 3, { attemptId: first.id }, 409),
  ]);
  let latest;
  try {
    await Promise.race([
      entered.promise,
      pending.then(() => assert.fail('Explanation did not start')),
    ]);
    setTime(first.nextReviewAt);
    latest = await trainingSubmit(profile.id, white, { cycleId: first.cycleId });
    assert.equal(latest.hintLevel, 0);
    assert.equal(latest.stage, 2);
  } finally {
    release.resolve();
    await pending;
    mock.mock.restore();
  }
  const [outcome] = await pending;
  if (outcome.status === 'rejected') throw outcome.reason;
  assert.equal(outcome.value.code, 'stale_cycle');
  for (let stage = 3; stage <= 4; stage++) {
    setTime(latest.nextReviewAt);
    latest = await trainingSubmit(profile.id, white, { cycleId: latest.cycleId });
    assert.equal(latest.stage, stage);
  }
  assert.equal(latest.status, 'mastered');
  assert.equal((await trainingHint(profile.id, white, 3, { attemptId: latest.id })).hintLevel, 0);
  assert.equal(
    (await trainingHint(profile.id, white, 3, { attemptId: first.id }, 409)).code,
    'stale_cycle',
  );
  assert.equal((await trainingGet('progress', profile.id)).correctUnassisted, 4);
});

test('failed or concurrently superseded explanations do not record assistance', async (t) => {
  const { white } = await trainingPuzzleFixture(t, 'failed-hints');
  const profile = await learner();
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  let timeout = true;
  const python = PythonAnalyzer.prototype.puzzle.bind(analyzer);
  t.mock.method(analyzer, 'puzzle', async (input, signal) => {
    if (input.operation === 'explain_facts' && timeout) throw new AnalyzerError('analyzer_timeout');
    return python(input, signal);
  });
  assert.equal(
    (await trainingHint(profile.id, white, 3, { cycleId: null }, 504)).code,
    'analyzer_timeout',
  );
  assert.equal((await trainingGet('progress', profile.id)).hintRequests, 0);
  timeout = false;
  const provider = app.get(explanationProvider);
  const explain = provider.explain.bind(provider);
  t.mock.method(provider, 'explain', async (...args) => {
    entered.resolve();
    await release.promise;
    return explain(...args);
  });
  const pending = trainingHint(profile.id, white, 3, { cycleId: null }, 409);
  try {
    await Promise.race([
      entered.promise,
      delay(2_000, undefined, { ref: false }).then(() => assert.fail('Explanation never started')),
    ]);
    const solved = await trainingSubmit(profile.id, white);
    assert.equal(solved.hintLevel, 0);
    assert.equal(solved.stage, 1);
  } finally {
    release.resolve();
    assert.equal((await pending).code, 'stale_cycle');
  }
  assert.equal((await trainingGet('progress', profile.id)).hintRequests, 0);
});

test('upgrading a database with training history preserves past attempts as independent', async (t) => {
  const prior = await previousSchema(t);
  for (const migration of [
    '20261205000000_chesscom_game_urls',
    '20261205010000_add_puzzles',
    '20261206000000_add_training_assessments',
    '20261207000000_add_training_progress',
    '20261209000000_background_operations',
  ]) {
    await prior.query(readFileSync(new URL(`${migration}/migration.sql`, migrations), 'utf8'));
  }
  const gameId = await seedPreviousGame(
    prior,
    'fixture',
    'old-hints-game',
    'https://example.test/old',
  );
  const analysisId = randomUUID();
  await prior.query(
    `INSERT INTO "Analysis" ("id", "gameId", "scope", "fingerprint", "status",
      "contractVersion", "settings", "startedAt", "attemptId", "leaseUntil")
    VALUES ($1, $2, 'WHITE', 'old-hints-analysis', 'COMPLETED', 2, '{}', NOW(), $3, NOW())`,
    [analysisId, gameId, randomUUID()],
  );
  const {
    fen,
    ply,
    moveNumber,
    playedMove,
    bestMove,
    bestEvaluation,
    playedEvaluation,
    principalVariation,
  } = whitePuzzleCandidate;
  const mistakeId = randomUUID();
  await prior.query(
    `INSERT INTO "Mistake" ("id","analysisId","ply","moveNumber","color","fen","playedMove",
      "bestMove","bestEvaluation","playedEvaluation","principalVariation")
    VALUES ($1,$2,$3,$4,'WHITE',$5,$6,$7,$8,$9,$10)`,
    [
      mistakeId,
      analysisId,
      ply,
      moveNumber,
      fen,
      playedMove,
      bestMove,
      bestEvaluation,
      playedEvaluation,
      principalVariation,
    ],
  );
  const puzzleId = randomUUID();
  await prior.query(
    `INSERT INTO "Puzzle" ("id","mistakeId","fingerprint","status","initialFen",
      "color","playedMove","solution","settings","engineVersion","attemptId","leaseUntil")
    VALUES ($1,$2,'training-exercise-v1','READY',$3,'WHITE',$4,$5,'{}','Stockfish fixture',$6,NOW())`,
    [puzzleId, mistakeId, fen, playedMove, bestMove, randomUUID()],
  );
  const learnerId = randomUUID();
  await prior.query(
    `INSERT INTO "Learner" ("id","browserId","username","updatedAt")
    VALUES ($1,$2,'maple_knight',NOW())`,
    [learnerId, randomUUID()],
  );
  await prior.query(
    `INSERT INTO "PuzzleAttempt" ("id","learnerId","puzzleId","idempotencyKey","move","outcome",
      "attemptedAt","stageAfter","cycleAfter","nextReviewAfter")
    VALUES ($1,$2,$3,$4,$5,'CORRECT',NOW(),1,$6,NOW() + INTERVAL '1 day')`,
    [randomUUID(), learnerId, puzzleId, randomUUID(), bestMove, randomUUID()],
  );
  const [before] = (await prior.query('SELECT * FROM "PuzzleAttempt"')).rows;
  await prior.query(
    readFileSync(new URL('20261211000000_training_hints/migration.sql', migrations), 'utf8'),
  );
  assert.deepEqual((await prior.query('SELECT * FROM "PuzzleAttempt"')).rows, [
    { ...before, hintLevel: 0 },
  ]);
  assert.equal((await prior.query('SELECT * FROM "PuzzleHint"')).rowCount, 0);
});
