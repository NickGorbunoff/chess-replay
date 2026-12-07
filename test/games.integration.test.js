import 'reflect-metadata';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { AnalyzerError, readSettings } from '../dist/analysis/analysis-contract.js';
import { AnalysisRepository } from '../dist/analysis/analysis.repository.js';
import { PythonAnalyzer } from '../dist/analysis/python-analyzer.js';
import { AppModule } from '../dist/app.module.js';
import { DatabaseService } from '../dist/database/database.service.js';
import { GamesRepository } from '../dist/games/games.repository.js';
import { PuzzlesRepository } from '../dist/puzzles/puzzles.repository.js';
import { TrainingClock } from '../dist/training/training-clock.js';

const { TEST_DATABASE_URL } = process.env;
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
  throw new Error('TEST_DATABASE_URL must point to the dedicated Compose postgres-test service; see README.md');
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
let analyses;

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
  analyses = app.get(AnalysisRepository);
});

after(async () => {
  try {
    try {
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
  const { rows: [settings] } = await verifier.query('SHOW TimeZone');
  assert.equal(settings.TimeZone, 'Europe/Warsaw');

  const input = game('timezone-regression');
  const stored = await repository.insertIfAbsent(input);
  assert.deepEqual(stored.endedAt, input.endedAt);

  const { rows: [persisted] } = await verifier.query(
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
    const blocker = new pg.Client({ connectionString: databaseUrl.toString(), connectionTimeoutMillis: 2_000 });
    let pending;
    try {
      await blocker.connect();
      const { rows: [{ pid }] } = await blocker.query('SELECT pg_backend_pid() AS pid');
      await blocker.query('BEGIN');
      const { rows: [first] } = await blocker.query(
        `INSERT INTO public."Game" (
          "id", "provider", "externalGameId", "sourceUrl", "pgn",
          "whiteUsername", "blackUsername", "endedAt", "updatedAt"
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)
        RETURNING *`,
        [randomUUID(), input.provider, input.externalGameId, input.sourceUrl, input.pgn,
          input.whiteUsername, input.blackUsername, input.endedAt],
      );

      pending = repository.insertIfAbsent(competingInput);
      // Attach a handler while polling. Await the original promise to surface any error.
      pending.catch(() => {});
      await waitForBlockedInsert(pid);
      await blocker.query(outcome);

      const stored = await pending;
      if (outcome === 'COMMIT') {
        assert.deepEqual(stored, first);
      } else {
        const { id, createdAt, updatedAt, ...metadata } = stored;
        assert.notEqual(id, first.id);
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
        await pending?.catch(() => {});
      }
    }
  });
}

test('PostgreSQL rejects duplicate source identities and permits the same ID for another provider', async () => {
  const input = game('composite-key');
  const first = await client.game.create({ data: input });
  await assert.rejects(client.game.create({ data: input }), (error) => {
    assert.equal(error.code, 'P2002');
    assert.equal(error.meta?.driverAdapterError?.cause?.constraint?.index, 'Game_provider_externalGameId_key');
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
  chessComResponses.set(`${path}/archives`, () => Response.json({
    archives: Object.keys(months).map((month) => `https://api.chess.com${path}/${month}`),
  }));
  for (const [month, games] of Object.entries(months)) {
    chessComResponses.set(`${path}/${month}`, () => Response.json({ games }));
  }
}

async function request(path, { status = 200, ...init } = {}) {
  const response = await httpFetch(new URL(path, apiUrl), init);
  const body = await response.json();
  assert.equal(response.status, status, JSON.stringify(body));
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
    username: 'single_import', selectedCount: 1, importedCount: 1, existingCount: 0,
    gameIds: [id], scanStatus: 'complete',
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

test('applies custom and default limits in newest-first order and counts new and existing games', async () => {
  const username = 'multi_import';
  const recent = Array.from({ length: 19 }, (_, i) => archiveGame(username, 810001 + i, i));
  const older = [archiveGame(username, 820001, -1), archiveGame(username, 820002, -2)];
  mockArchives(username, { '2026/10': older, '2026/11': recent });

  const custom = await importGames({ username, limit: 2 });
  assert.equal(custom.selectedCount, 2);
  assert.equal(custom.importedCount, 2);
  assert.equal(custom.existingCount, 0);
  assert.equal(chessComRequests.filter((path) => path.endsWith('/multi_import/games/2026/10')).length, 0);

  const full = await importGames({ username });
  assert.equal(full.selectedCount, 20);
  assert.equal(full.importedCount, 18);
  assert.equal(full.existingCount, 2);
  assert.deepEqual(full.gameIds.slice(0, 2), custom.gameIds);
  const details = await Promise.all(full.gameIds.map((id) => request(`/games/${id}`)));
  assert.deepEqual(details.map((game) => game.externalGameId),
    [...recent.toReversed(), older[0]].map((game) => game.uuid));
});

test('repeated imports return the same IDs and leave stored PGN, timestamps, and metadata intact', async () => {
  const username = 'repeat_import';
  const entry = archiveGame(username, 830001, 20);
  mockArchives(username, { '2026/11': [entry] });
  const first = await importGames({ username });
  const [id] = first.gameIds;
  const before = await request(`/games/${id}`);
  mockArchives(username, { '2026/11': [{ ...entry, pgn: entry.pgn + ' {Edited}', black: { username: 'replacement' } }] });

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
  assert.equal(imports.reduce((sum, result) => sum + result.importedCount, 0), 2);
  assert.equal(await client.game.count({ where: { whiteUsername: username } }), 2);
});

test('distinguishes fewer eligible games, an exhausted empty scan, and an archive-limited scan', async () => {
  mockArchives('few_games', { '2026/11': [archiveGame('few_games', 850001, 10)] });
  const few = await importGames({ username: 'few_games', limit: 5 });
  assert.equal(few.scanStatus, 'complete');
  assert.equal(few.selectedCount, 1);

  mockArchives('empty_games', { '2026/11': [] });
  assert.deepEqual(await importGames({ username: 'empty_games' }), {
    username: 'empty_games', selectedCount: 0, importedCount: 0, existingCount: 0, gameIds: [],
    scanStatus: 'complete',
  });

  mockArchives('limited_import', {
    '2026/11': [archiveGame('limited_import', 850002, 20)],
    '2026/10': [], '2026/09': [], '2026/08': [], '2026/07': [], '2026/06': [], '2026/05': [],
  });
  const partial = await importGames({ username: 'limited_import', limit: 5 });
  assert.equal(partial.scanStatus, 'archive_limit_reached');
  assert.equal(partial.selectedCount, 1);
  assert.equal(partial.importedCount, 1);
  assert.equal(chessComRequests.some((path) => path.endsWith('/limited_import/games/2026/05')), false);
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
    chessComResponses.set(`/pub/player/${username}/games/archives`,
      () => new Response('private upstream content', { status: upstreamStatus }));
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
  mockArchives(username, { '2026/11': [
    archiveGame(username, 800099, 20),
    archiveGame(username, 800098, 30),
    archiveGame(username, 800097, 10),
  ] });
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
      username, selectedCount: 3, importedCount: 1, existingCount: 0,
      gameIds: [persisted.id], scanStatus: 'complete',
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
  const black = await repository.insertIfAbsent({ ...entry, externalGameId: 'page-black', blackUsername: username });
  const older = await repository.insertIfAbsent({
    ...entry, externalGameId: 'page-older', whiteUsername: username,
    endedAt: new Date(entry.endedAt.getTime() - 1_000),
  });
  const expected = [[white.id, black.id].sort().reverse(), [older.id]].flat();
  const first = await request('/games?limit=1&username=%20PAGE_PLAYER%20');
  assert.equal(first.games[0].id, expected[0]);
  assert.ok(first.nextCursor);
  assert.equal('pgn' in first.games[0], false);

  const second = await request(`/games?limit=2&username=page_player&cursor=${first.nextCursor}`);
  assert.deepEqual(second.games.map((game) => game.id), expected.slice(1));
  assert.equal(second.nextCursor, null);
  assert.ok(second.games.every((game) => !('pgn' in game)));

  const unfiltered = await request('/games?limit=100');
  assert.ok(expected.every((id) => unfiltered.games.some((game) => game.id === id)));
  assert.deepEqual(await request('/games?username=missing_from_database'), { games: [], nextCursor: null });
});

test('rejects invalid input and returns 404 for a valid but unknown game ID', async () => {
  const count = chessComRequests.length;
  for (const body of [
    {}, { username: 2 }, { username: 'a/b' }, { username: ' ' }, { username: 'valid', limit: '2' },
    { username: 'valid', limit: null }, { username: 'valid', limit: 0 }, { username: 'valid', limit: 21 },
    { username: 'valid', limit: 1.5 },
  ]) {
    assert.equal((await importGames(body, 400)).code, 'invalid_input');
  }
  assert.equal(chessComRequests.length, count);
  for (const path of ['/games?limit=101', '/games?limit=1.5', '/games?cursor=abc', '/games?username=a%2Fb', '/games/bad-id']) {
    assert.equal((await request(path, { status: 400 })).code, 'invalid_input');
  }
  assert.equal((await request(`/games/${randomUUID()}`, { status: 404 })).code, 'game_not_found');
});

function analyze(id, body, status = 200) {
  return request(`/games/${id}/analyze`, {
    status,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function candidate(ply = 6) {
  return {
    ply, moveNumber: 3, color: 'black',
    fen: 'r1bqkbnr/pppp1ppp/2n5/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR b KQkq - 3 3',
    playedMove: 'g8f6', bestMove: 'g7g6',
    bestEvaluation: { kind: 'cp', value: 30, winning: null },
    playedEvaluation: { kind: 'mate', value: -1, winning: false },
    centipawnLoss: null, principalVariation: ['g7g6', 'h5f3'],
  };
}

function mockAnalyzer(t, run = async () => ({ engineVersion: 'Stockfish fixture', positions: 3, mistakes: [candidate()] })) {
  const state = { engine: 'test-engine-v1' };
  t.mock.method(analyzer, 'prepare', async () => ({ executable: '/stockfish', identity: state.engine }));
  const call = t.mock.method(analyzer, 'run', run);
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

  const repeated = await analyze(stored.id, { scope: 'black', settings: { depth: 12, max_positions: 100 } });
  assert.deepEqual(repeated, { ...started, reused: true });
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

test('different settings, sides, and engine identities produce separate analyses', async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-settings'));
  const { state, call } = mockAnalyzer(t, async () => ({
    engineVersion: 'Stockfish fixture', positions: 1, mistakes: [],
  }));
  const original = await analyze(stored.id, {});
  const newSettings = await analyze(stored.id, { settings: { depth: 13 } });
  const newSide = await analyze(stored.id, { scope: 'black' });
  state.engine = 'test-engine-v2';
  const newEngine = await analyze(stored.id, {});
  assert.equal(new Set([original.id, newSettings.id, newSide.id, newEngine.id]).size, 4);
  assert.equal(call.mock.callCount(), 4);
});

test('reports RUNNING for equivalent work and limits independent processes without holding a transaction', { timeout: 5000 }, async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-concurrent'));
  const other = await repository.insertIfAbsent(game('analysis-other'));
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const { call } = mockAnalyzer(t, async () => {
    entered.resolve();
    await release.promise;
    return { engineVersion: 'Stockfish fixture', positions: 0, mistakes: [] };
  });
  const pending = analyze(stored.id, {});
  try {
    await entered.promise;
    const history = await request(`/games/${stored.id}/analyses`);
    assert.equal(history[0].status, 'RUNNING');
    const duplicate = await analyze(stored.id, {}, 409);
    assert.equal(duplicate.code, 'analysis_running');
    assert.equal(duplicate.analysisId, history[0].id);
    assert.equal((await analyze(other.id, {}, 429)).code, 'analysis_capacity_reached');
    assert.deepEqual(await request(`/games/${other.id}/analyses`), []);
    assert.equal(call.mock.callCount(), 1);
  } finally {
    release.resolve();
    await pending;
  }
});

test('the database grants a single claim and rejects results from replaced attempts', async () => {
  const stored = await repository.insertIfAbsent(game('analysis-database-claim'));
  const settings = readSettings({});
  const claims = await Promise.all(Array.from({ length: 4 }, () =>
    analyses.claim(stored.id, 'both', 'database-concurrency-fixture', settings, 90_000),
  ));
  const [winner, ...extra] = claims.filter((claim) => claim.kind === 'claimed');
  assert.ok(winner);
  assert.deepEqual(extra, []);
  assert.ok(claims.filter((claim) => claim.kind === 'existing').every((claim) => claim.row.id === winner.id));

  await client.analysis.update({ where: { id: winner.id }, data: { leaseUntil: new Date(0) } });
  const retry = await analyses.claim(stored.id, 'both', 'database-concurrency-fixture', settings, 90_000);
  assert.equal(retry.kind, 'claimed');
  assert.equal(retry.id, winner.id);
  assert.notEqual(retry.attemptId, winner.attemptId);
  assert.equal(await analyses.fail(winner.id, winner.attemptId, 'stale_failure', 1), false);
  assert.equal(await analyses.complete(winner.id, winner.attemptId, {
    engineVersion: 'old fixture', positions: 0, mistakes: [],
  }, 1), false);
  assert.equal(await analyses.fail(retry.id, retry.attemptId, 'analyzer_failed', 2), true);
});

test('persists sanitized failures and retries failed and stale rows with the same ID', async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-retry'));
  let fail = true;
  mockAnalyzer(t, async () => {
    if (fail) throw new AnalyzerError('analyzer_timeout');
    return { engineVersion: 'Stockfish fixture', positions: 3, mistakes: [candidate()] };
  });
  const failure = await analyze(stored.id, {}, 504);
  assert.equal(failure.code, 'analyzer_timeout');
  const failed = await request(`/analyses/${failure.analysisId}`);
  assert.equal(failed.status, 'FAILED');
  assert.equal(failed.failureCode, 'analyzer_timeout');
  assert.equal(failed.mistakeCount, 0);
  assert.deepEqual(failed.mistakes, []);
  assert.equal(failed.engineVersion, null);

  await client.analysis.update({
    where: { id: failure.analysisId }, data: { status: 'RUNNING', leaseUntil: new Date(0) },
  });
  fail = false;
  const recovered = await analyze(stored.id, {});
  assert.equal(recovered.id, failure.analysisId);
  assert.equal(recovered.reused, false);
  const completed = await request(`/analyses/${recovered.id}`);
  assert.equal(completed.failureCode, null);
  assert.equal(completed.mistakeCount, 1);

  fail = true;
  const secondFailure = await analyze(stored.id, { scope: 'black' }, 504);
  fail = false;
  const secondRetry = await analyze(stored.id, { scope: 'black' });
  assert.equal(secondRetry.id, secondFailure.analysisId);
});

test('rolls back results and all candidates if a candidate insert fails', async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-atomic'));
  mockAnalyzer(t, async () => ({ engineVersion: 'Stockfish fixture', positions: 3, mistakes: [candidate(), candidate(7)] }));
  await client.$executeRaw`ALTER TABLE "Mistake" ADD CONSTRAINT test_reject_candidate CHECK ("ply" <> 7)`;
  try {
    const error = await analyze(stored.id, {}, 503);
    assert.equal(error.code, 'database_error');
    assert.doesNotMatch(JSON.stringify(error), /constraint|SELECT|test_reject/);
    const persisted = await request(`/analyses/${error.analysisId}`);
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
    { scope: 'red' }, { settings: null }, { settings: { depth: 0 } },
    { settings: { threads: 2.5 } }, { settings: { invalid: 0 } }, { extra: 'ignored' },
  ]) assert.equal((await analyze(stored.id, input, 400)).code, 'invalid_input');
  assert.equal((await analyze('bad-id', {}, 400)).code, 'invalid_input');
  assert.equal((await analyze(randomUUID(), {}, 404)).code, 'game_not_found');
  assert.equal((await request(`/games/${randomUUID()}/analyses`, { status: 404 })).code, 'game_not_found');
  assert.equal((await request(`/analyses/${randomUUID()}`, { status: 404 })).code, 'analysis_not_found');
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

test('cancels a running analysis when the HTTP client disconnects', { timeout: 5000 }, async (t) => {
  const stored = await repository.insertIfAbsent(game('analysis-disconnect'));
  const entered = Promise.withResolvers();
  const finished = Promise.withResolvers();
  mockAnalyzer(t, async (_target, _pgn, _scope, _settings, signal) => {
    signal.addEventListener('abort', finished.resolve, { once: true });
    entered.resolve();
    await finished.promise;
    throw new AnalyzerError('analysis_cancelled');
  });
  const disconnect = new AbortController();
  const response = httpFetch(new URL(`/games/${stored.id}/analyze`, apiUrl), {
    method: 'POST', signal: disconnect.signal,
  });
  const aborted = assert.rejects(response, { name: 'AbortError' });
  try {
    await entered.promise;
    disconnect.abort();
    await aborted;
    for (let attempt = 0; attempt < 50; attempt++) {
      const [row] = await request(`/games/${stored.id}/analyses`);
      if (row.status === 'FAILED') {
        assert.equal(row.failureCode, 'analysis_cancelled');
        return;
      }
      await delay(20);
    }
    assert.fail('Disconnected analysis did not become FAILED');
  } finally {
    disconnect.abort();
    finished.resolve();
  }
});

test('real Python and Stockfish analysis through REST', { skip: process.env.RUN_REAL_ANALYZER !== '1' }, async () => {
  const realPgn = readFileSync(new URL('../analysis/tests/fixtures/short-mate.pgn', import.meta.url), 'utf8');
  const stored = await repository.insertIfAbsent({ ...game('real-analyzer-smoke'), pgn: realPgn });
  const result = await analyze(stored.id, { scope: 'black', settings: { max_positions: 3, depth: 8 } });
  assert.equal(result.status, 'COMPLETED');
  const details = await request(`/analyses/${result.id}`);
  assert.match(details.engineVersion, /stockfish/i);
  assert.equal(details.positions, 3);
  assert.ok(details.mistakes.some((mistake) => mistake.ply === 6 && mistake.playedEvaluation.kind === 'mate'));

  const missedMate = realPgn.replace('Qxf7#', 'Qh3');
  const other = await repository.insertIfAbsent({ ...game('real-puzzle-smoke'), pgn: missedMate });
  const white = await analyze(other.id, { scope: 'white', settings: { max_positions: 4, depth: 12 } });
  const page = await generatePuzzles(white.id, { afterPly: 6, limit: 1 });
  assert.equal(page.createdCount, 1, JSON.stringify(page));
  const [puzzle] = page.puzzleIds;
  const path = `/puzzles/${puzzle}/check`;
  assert.deepEqual(await puzzlePost(path, { move: 'h5f7' }), { correct: true, outcome: 'correct' });
  assert.deepEqual(await puzzlePost(path, { move: 'h5h3' }), { correct: false, outcome: 'incorrect' });
});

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
    mockArchives(username, { '2026/11': [{
      ...next, pgn: next.pgn + '\n{Changed PGN}', black: { username: 'different_opponent' },
    }] });
    for (let attempt = 0; attempt < 2; attempt++) {
      const repeated = await importGames({ username });
      assert.deepEqual(repeated.gameIds, [id]);
      assert.equal(repeated.existingCount, 1);
      assert.equal(repeated.importedCount, 0);
    }
    const after = await request(`/games/${id}`);
    assert.deepEqual(after, { ...before, externalGameId: entry.uuid });
    assert.equal(await client.game.count({ where: { provider: 'chess.com', whiteUsername: username } }), 1);
    assert.equal((await request(`/analyses/${analysis.id}`)).gameId, id);
  });
}

function providerGame(entry, withUuid = true) {
  return {
    ...game('unused'), provider: 'chess.com', sourceUrl: entry.url,
    externalGameId: withUuid ? entry.uuid : `url:${entry.url}`,
    whiteUsername: entry.white.username,
  };
}

test('concurrent mixed-identity writes create exactly one row and do not replace original metadata', async () => {
  const entry = archiveGame('mixed_identity', 870003, 40);
  const versions = [providerGame(entry, false), { ...providerGame(entry), pgn: pgn + '\n{UUID payload}' }];
  const results = await Promise.all(Array.from({ length: 10 }, (_, index) =>
    repository.insertIfAbsentWithStatus(versions[index % 2])));
  const [created, ...extra] = results.filter((result) => result.created);
  assert.ok(created);
  assert.deepEqual(extra, []);
  assert.ok(results.every(({ game }) => game.id === created.game.id));
  const rows = await client.game.findMany({ where: { provider: 'chess.com', sourceUrl: entry.url } });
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
  assert.deepEqual(await repository.insertIfAbsentWithStatus({ ...input, sourceUrl: urlB }),
    { game: gameA, created: false });
  assert.deepEqual(await repository.insertIfAbsentWithStatus({
    ...input, sourceUrl: urlB, externalGameId: `url:${urlB}`,
  }), { game: gameA, created: false });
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
  assert.equal(await client.game.count({ where: { provider: 'chess.com', whiteUsername: username } }), 2);
  await assert.rejects(client.game.create({ data: { ...providerGame(first), externalGameId: second.uuid } }),
    { code: 'P2002' });
});

test('imports one row per archive identity and leaves unfinished games out of PostgreSQL', async () => {
  const username = 'archive_eligibility';
  const first = archiveGame(username, 870008, 40, { pgn: pgn + '\n{Completed. *}\n; note\n' });
  const older = archiveGame(username, 870009, 30);
  const unfinished = archiveGame(username, 870010, 50, { pgn: '1. e4 *' });
  mockArchives(username, { '2026/11': [unfinished, { ...first, uuid: undefined }, first, older] });
  const imported = await importGames({ username, limit: 2 });
  assert.equal(imported.importedCount, 2);
  const rows = await client.game.findMany({ where: { provider: 'chess.com', whiteUsername: username } });
  assert.deepEqual(rows.map(({ externalGameId }) => externalGameId).sort(), [first.uuid, older.uuid]);

  const onlyUnfinished = 'only_unfinished';
  mockArchives(onlyUnfinished, { '2026/11': [archiveGame(onlyUnfinished, 870011, 50, { pgn: '1. e4 *' })] });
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
  await pgClient.query(`INSERT INTO "Game" ("id", "provider", "externalGameId", "sourceUrl", "pgn",
    "whiteUsername", "blackUsername", "endedAt", "updatedAt")
    VALUES ($1, $2, $3, $4, $5, 'maple_knight', 'river_bishop', NOW(), NOW())`,
  [id, provider, externalGameId, sourceUrl, pgn]);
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
  await previous.query(`INSERT INTO "Analysis" ("id", "gameId", "scope", "fingerprint", "status",
      "contractVersion", "settings", "startedAt", "attemptId", "leaseUntil")
    VALUES ($1, $2, 'BOTH', 'migration-fixture', 'COMPLETED', 1, '{}', NOW(), $3, NOW())`,
  [randomUUID(), fallback, randomUUID()]);
  const before = (await previous.query('SELECT * FROM "Game" ORDER BY "id"')).rows;
  const history = (await previous.query('SELECT * FROM "Analysis"')).rows;

  await applyIdentityMigration(previous);
  assert.deepEqual((await previous.query('SELECT * FROM "Game" ORDER BY "id"')).rows, before);
  assert.deepEqual((await previous.query('SELECT * FROM "Analysis"')).rows, history);
  assert.deepEqual((await previous.query('SELECT * FROM "ChessComGameUrl" ORDER BY "url"')).rows,
    [{ url: sourceUrl, gameId: fallback }, { url: uuidUrl, gameId: withUuid }]);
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
  assert.equal((await previous.query(`SELECT to_regclass('"ChessComGameUrl"') AS alias_table`))
    .rows[0].alias_table, null);
});

function puzzlePost(path, body = {}, status = 200) {
  return request(path, { status, method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

function generatePuzzles(analysisId, body, status) {
  return puzzlePost(`/analyses/${analysisId}/puzzles/generate`, body, status);
}

const whitePuzzleCandidate = {
  ...candidate(7), moveNumber: 4, color: 'white',
  fen: 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4',
  playedMove: 'h5h3', bestMove: 'h5f7', principalVariation: ['h5f7'],
};

function assessment(mistake, accepted = [mistake.bestMove]) {
  const lines = [
    { move: mistake.bestMove, evaluation: mistake.bestEvaluation, variation: mistake.principalVariation },
    { move: mistake.playedMove, evaluation: mistake.playedEvaluation, variation: [mistake.playedMove] },
  ];
  return { ...mistake, training: { lines, accepted_moves: accepted } };
}

async function puzzleAnalysis(t, key, mistakes = [assessment(candidate())]) {
  const stored = await repository.insertIfAbsent(game(key));
  mockAnalyzer(t, async () => ({ engineVersion: 'Stockfish fixture', positions: 4, mistakes }));
  const analysis = await analyze(stored.id, {});
  return { stored, analysis };
}

test('creates exactly one exercise per candidate using saved results, including review', async (t) => {
  const { analysis } = await puzzleAnalysis(t, 'exercise-outcomes', [assessment(candidate()), assessment(whitePuzzleCandidate, [])]);
  const validation = t.mock.method(analyzer, 'puzzle', async () => { throw new Error('Generation must not invoke Python'); });

  const first = await generatePuzzles(analysis.id, { limit: 1 });
  assert.equal(first.createdCount, 1);
  assert.equal(first.reviewCount, 0);
  assert.equal(first.nextAfterPly, 6);
  const second = await generatePuzzles(analysis.id, { afterPly: first.nextAfterPly });
  assert.equal(second.createdCount, 1);
  assert.equal(second.reviewCount, 1);
  assert.equal(second.nextAfterPly, null);
  const repeated = await generatePuzzles(analysis.id);
  assert.deepEqual(repeated, {
    createdCount: 0, existingCount: 2, reviewCount: 1, rejectedCount: 0, rejections: [],
    puzzleIds: [...first.puzzleIds, ...second.puzzleIds], nextAfterPly: null,
  });
  assert.equal(validation.mock.callCount(), 0);

  const [id] = second.puzzleIds;
  assert.equal((await request(`/puzzles/${id}`)).mode, 'review');
  const review = await request(`/puzzles/${id}/review`);
  assert.equal(review.playedMove, whitePuzzleCandidate.playedMove);
  assert.equal(review.lines[0].move, whitePuzzleCandidate.bestMove);
  assert.equal((await puzzlePost(`/puzzles/${id}/check`, { move: 'h5f7' }, 409)).code, 'review_only');
  await request(`/puzzles/${first.puzzleIds[0]}/review`, { status: 404 });
});

test('legacy analyses materialize a review without guessing acceptable alternatives', async (t) => {
  const { analysis } = await puzzleAnalysis(t, 'exercise-legacy', [whitePuzzleCandidate]);
  const { puzzleIds: [id], reviewCount } = await generatePuzzles(analysis.id);
  assert.equal(reviewCount, 1);
  const review = await request(`/puzzles/${id}/review`);
  assert.deepEqual(review.lines.map((line) => line.move), ['h5f7', 'h5h3']);
});

test('rejects invalid puzzle inputs and rejects generation for missing or incomplete analyses', async (t) => {
  for (const body of [[], { limit: 11 }, { afterPly: -1 }, { minMarginCp: '75' }, { minImprovementCp: 0 }]) {
    assert.equal((await generatePuzzles(randomUUID(), body, 400)).code, 'invalid_input');
  }
  assert.equal((await generatePuzzles('invalid-id', {}, 400)).code, 'invalid_input');
  assert.equal((await generatePuzzles(randomUUID(), {}, 404)).code, 'analysis_not_found');
  const stored = await repository.insertIfAbsent(game('puzzle-incomplete'));
  mockAnalyzer(t, async () => { throw new AnalyzerError('analyzer_failed'); });
  const failed = await analyze(stored.id, {}, 502);
  assert.equal((await generatePuzzles(failed.analysisId, {}, 409)).code, 'analysis_not_completed');
});

test('concurrent generation returns one exercise and cascades with the source game', async (t) => {
  const { stored, analysis } = await puzzleAnalysis(t, 'exercise-concurrent');
  const [a, b] = await Promise.all([generatePuzzles(analysis.id), generatePuzzles(analysis.id)]);
  assert.deepEqual(a.puzzleIds, b.puzzleIds);
  assert.equal(a.createdCount + b.createdCount, 1);
  assert.equal(a.existingCount + b.existingCount, 1);
  assert.equal(await client.puzzle.count({ where: { mistake: { analysisId: analysis.id } } }), 1);
  await client.game.delete({ where: { id: stored.id } });
  assert.equal(await client.puzzle.findUnique({ where: { id: a.puzzleIds[0] } }), null);
});

test('preserves partial generation progress on a database failure and retries safely', async (t) => {
  const { analysis } = await puzzleAnalysis(t, 'exercise-partial', [assessment(candidate()), assessment(whitePuzzleCandidate)]);
  const repo = app.get(PuzzlesRepository);
  const materialize = repo.materialize.bind(repo);
  const failed = t.mock.method(repo, 'materialize', async (mistake, answer) => {
    if (mistake.color === 'WHITE') throw new Error('private connection string');
    return materialize(mistake, answer);
  });
  const response = await generatePuzzles(analysis.id, {}, 503);
  assert.equal(response.code, 'database_error');
  assert.equal(response.progress.createdCount, 1);
  assert.doesNotMatch(JSON.stringify(response), /private connection string|stack/);
  failed.mock.restore();
  const retried = await generatePuzzles(analysis.id);
  assert.equal(retried.createdCount, 1);
  assert.equal(retried.existingCount, 1);
});

test('lists and filters exercise modes by game and the player to move without leaking solutions', async (t) => {
  const { stored, analysis } = await puzzleAnalysis(t, 'exercise-list', [assessment(candidate()), assessment(whitePuzzleCandidate, [])]);
  const generated = await generatePuzzles(analysis.id);
  const base = `/puzzles?gameId=${stored.id}`;
  const first = await request(base + '&limit=1');
  const last = await request(base + '&limit=1&cursor=' + first.nextCursor);
  assert.equal(first.puzzles[0].id, first.nextCursor);
  assert.equal(last.nextCursor, null);
  assert.deepEqual([first.puzzles[0].id, last.puzzles[0].id], [...generated.puzzleIds].sort());
  for (const [username, expectedColor, mode] of [['MAPLE_KNIGHT', 'WHITE', 'review'], ['RiVeR_BiShOp', 'BLACK', 'solve']]) {
    const { puzzles: [puzzle, ...others] } = await request(base + '&username=' + username);
    assert.deepEqual(others, []);
    assert.equal(puzzle.color, expectedColor);
    assert.equal(puzzle.mode, mode);
    assert.equal(puzzle.playerUsername, username.toLowerCase());
    assert.equal(puzzle.gameId, stored.id);
    assert.deepEqual(Object.keys(puzzle).sort(), [
      'color', 'createdAt', 'gameId', 'id', 'initialFen', 'mode', 'moveNumber', 'playerUsername', 'ply',
    ]);
    assert.deepEqual(await request(`/puzzles/${puzzle.id}`), puzzle);
  }
  assert.deepEqual(await request(base + '&username=someone_else'), { puzzles: [], nextCursor: null });
  assert.equal((await request('/puzzles?cursor=invalid', { status: 400 })).code, 'invalid_input');
  assert.equal((await request(`/puzzles/${randomUUID()}`, { status: 404 })).code, 'puzzle_not_found');
});

test('accepts multiple saved answers and distinguishes played, unassessed and illegal moves', async (t) => {
  const mistake = assessment(whitePuzzleCandidate, ['h5f7', 'h5g6']);
  mistake.training.lines.push({
    move: 'h5g6', evaluation: { kind: 'cp', value: 330, winning: null }, variation: ['h5g6'],
  });
  const { analysis } = await puzzleAnalysis(t, 'exercise-check', [mistake]);
  const verify = t.mock.method(analyzer, 'puzzle', async (input, _signal, target) => {
    assert.equal(target, undefined);
    assert.equal(input.operation, 'check_move');
    return { version: 1, legal: input.move !== 'h5h1' };
  });
  const { puzzleIds: [id] } = await generatePuzzles(analysis.id);
  const path = `/puzzles/${id}/check`;
  assert.deepEqual(await puzzlePost(path, { move: 'h5f7' }), { correct: true, outcome: 'correct' });
  assert.deepEqual(await puzzlePost(path, { move: 'h5g6' }), { correct: true, outcome: 'correct' });
  assert.deepEqual(await puzzlePost(path, { move: 'h5h3' }), { correct: false, outcome: 'incorrect' });
  assert.deepEqual(await puzzlePost(path, { move: 'h5e2' }), { correct: false, outcome: 'unrated' });
  assert.equal((await puzzlePost(path, { move: 'h5h1' }, 422)).code, 'illegal_move');
  assert.equal((await puzzlePost(path, { move: 'Qxf7#' }, 400)).code, 'invalid_input');
  assert.equal((await puzzlePost(`/puzzles/${randomUUID()}/check`, { move: 'h5f7' }, 404)).code, 'puzzle_not_found');
  assert.equal(verify.mock.callCount(), 5);
});

test('upgrades a populated previous puzzle schema while preserving historical rows', async (t) => {
  const prior = await previousSchema(t);
  await applyIdentityMigration(prior);
  await prior.query(readFileSync(new URL('20261205010000_add_puzzles/migration.sql', migrations), 'utf8'));
  const gameId = await seedPreviousGame(prior, 'fixture', 'old-exercise', 'https://example.test/old-exercise');
  const analysisId = randomUUID();
  await prior.query(`INSERT INTO "Analysis" ("id", "gameId", "scope", "fingerprint", "status",
      "contractVersion", "settings", "startedAt", "attemptId", "leaseUntil")
    VALUES ($1, $2, 'BLACK', 'old-analysis', 'COMPLETED', 1, '{}', NOW(), $3, NOW())`,
  [analysisId, gameId, randomUUID()]);
  const mistakeId = randomUUID();
  const puzzleId = randomUUID();
  const fixture = candidate();
  await prior.query(`INSERT INTO "Mistake" ("id", "analysisId", "ply", "moveNumber", "color", "fen",
      "playedMove", "bestMove", "bestEvaluation", "playedEvaluation", "principalVariation")
    VALUES ($1, $2, $3, $4, 'BLACK', $5, $6, $7, $8, $9, $10)`,
  [mistakeId, analysisId, fixture.ply, fixture.moveNumber, fixture.fen, fixture.playedMove, fixture.bestMove,
    fixture.bestEvaluation, fixture.playedEvaluation, fixture.principalVariation]);
  await prior.query(`INSERT INTO "Puzzle" ("id", "mistakeId", "fingerprint", "status", "initialFen",
      "color", "playedMove", "solution", "settings", "engineVersion", "attemptId", "leaseUntil")
    VALUES ($1, $2, 'old', 'READY', $3, 'BLACK', $4, $5, '{}', 'Stockfish fixture', $6, NOW())`,
  [puzzleId, mistakeId, fixture.fen, fixture.playedMove, fixture.bestMove, randomUUID()]);
  const before = (await prior.query('SELECT * FROM "Puzzle"')).rows;
  await prior.query(readFileSync(new URL('20261206000000_add_training_assessments/migration.sql', migrations), 'utf8'));
  assert.deepEqual((await prior.query('SELECT * FROM "Puzzle"')).rows, before);
  assert.equal((await prior.query('SELECT "training" FROM "Mistake"')).rows[0].training, null);
  await assert.rejects(prior.query('UPDATE "Puzzle" SET "status" = \'REVIEW\''), /Puzzle_outcome_check/);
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
  return puzzlePost('/training/attempts', {
    learnerId, puzzleId, move: 'h5f7', cycleId: null, idempotencyKey: randomUUID(), ...inputs,
  }, status);
}

function trainingTime(t) {
  const clock = app.get(TrainingClock);
  let current = new Date('2026-12-31T23:59:00Z');
  t.mock.method(clock, 'now', () => current);
  return (time) => { current = new Date(time); };
}

async function trainingPuzzleFixture(t, key) {
  const { analysis } = await puzzleAnalysis(t, key, [
    assessment(candidate()), assessment(whitePuzzleCandidate),
    assessment({ ...whitePuzzleCandidate, ply: 9 }, []),
  ]);
  const { puzzleIds: [black, white, review] } = await generatePuzzles(analysis.id);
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
  assert.ok((await trainingGet('queue', b.id, { limit: '50' })).puzzles.some((p) => p.id === black));
  const publicPuzzle = whitePage.puzzles.find((p) => p.id === white);
  for (const field of ['solution', 'playedMove', 'principalVariation', 'training']) assert.equal(field in publicPuzzle, false);
  assert.equal((await trainingSubmit(a.id, black, {}, 404)).code, 'puzzle_not_found');
  assert.equal((await trainingSubmit(a.id, review, {}, 404)).code, 'puzzle_not_found');
  assert.equal((await trainingSubmit(a.id, randomUUID(), {}, 404)).code, 'puzzle_not_found');
  assert.equal((await trainingSubmit(randomUUID(), white, {}, 404)).code, 'learner_not_found');
  assert.equal((await trainingGet('queue', randomUUID(), { status: 404 })).code, 'learner_not_found');
  await trainingSubmit(a.id, white);
  assert.equal((await trainingGet('progress', a.id)).totalAttempts, 1);
  assert.equal((await trainingGet('progress', otherBrowser.id)).totalAttempts, 0);
});

test('persists attempts and advances deterministically through due, scheduled and mastered', async (t) => {
  const setTime = trainingTime(t);
  const { white } = await trainingPuzzleFixture(t, 'training-lifecycle');
  const { white: nextPuzzle } = await trainingPuzzleFixture(t, 'training-lifecycle-next');
  const profile = await learner();
  assert.equal((await trainingSubmit(profile.id, white, { move: 'invalid' }, 400)).code, 'invalid_input');
  assert.equal((await trainingSubmit(profile.id, white, { move: 'h5h1' }, 422)).code, 'illegal_move');
  assert.equal((await trainingGet('history', profile.id)).attempts.length, 0);

  const firstKey = randomUUID();
  const wrong = await trainingSubmit(profile.id, white, { move: 'h5h3', idempotencyKey: firstKey });
  assert.equal(wrong.outcome, 'INCORRECT');
  assert.equal(wrong.stage, 0);
  assert.equal(wrong.status, 'due');
  assert.equal(wrong.nextReviewAt, '2026-12-31T23:59:00.000Z');
  assert.deepEqual(await trainingSubmit(profile.id, white, { move: 'h5h3', idempotencyKey: firstKey }), wrong);
  assert.equal((await trainingSubmit(profile.id, white, { idempotencyKey: firstKey }, 409)).code, 'idempotency_conflict');
  const earlyPage = await trainingGet('queue', profile.id, { limit: '1' });
  assert.equal(earlyPage.puzzles[0].id, white);
  assert.equal(earlyPage.puzzles[0].availability, 'due');
  const laterPage = await trainingGet('queue', profile.id, { limit: '1', cursor: earlyPage.nextCursor });
  assert.ok(laterPage.puzzles.some((p) => p.id !== white));
  assert.equal(laterPage.puzzles[0].availability, 'new');
  assert.equal((await trainingGet('progress', profile.id)).totalAttempts, 1);

  const first = await trainingSubmit(profile.id, white, { cycleId: wrong.cycleId });
  assert.equal(first.nextReviewAt, '2027-01-01T23:59:00.000Z');
  assert.equal((await trainingSubmit(profile.id, white, { cycleId: first.cycleId }, 409)).code, 'review_not_due');
  const practice = await puzzlePost(`/puzzles/${white}/check`, { move: 'h5f7' });
  assert.equal(practice.correct, true);
  assert.equal((await trainingGet('progress', profile.id)).totalAttempts, 2);
  assert.ok((await trainingGet('queue', profile.id, { limit: '50' })).puzzles.every((p) => p.id !== white));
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
  assert.equal((await trainingSubmit(profile.id, white, { cycleId: fourth.cycleId }, 409)).code, 'review_not_due');
  assert.ok((await trainingGet('queue', profile.id, { limit: '50' })).puzzles.every((p) => p.id !== white));
  const stats = await trainingGet('progress', profile.id);
  assert.equal(stats.masteredPuzzles, 1);
  assert.equal(stats.totalAttempts, 5);
  assert.equal(stats.incorrectAttempts, 1);
  assert.equal(stats.correctAttempts, 4);
  assert.equal(stats.accuracy, 0.8);
  assert.ok((await trainingGet('queue', profile.id, { limit: '50' })).puzzles.some((p) => p.id === nextPuzzle));
  const history = await trainingGet('history', profile.id, { limit: '1' });
  assert.equal(history.attempts[0].id, fourth.id);
  assert.equal(history.attempts[0].move, 'h5f7');
  assert.equal(history.attempts[0].ply, whitePuzzleCandidate.ply);
  assert.equal((await trainingGet('history', profile.id, { limit: '1', cursor: history.nextCursor })).attempts[0].id, third.id);
  assert.deepEqual(await trainingSubmit(profile.id, white, { move: 'h5h3', idempotencyKey: firstKey }), wrong);
});

test('concurrent correct attempts advance only once and a retry returns the saved response', async (t) => {
  trainingTime(t);
  const { white } = await trainingPuzzleFixture(t, 'training-concurrent');
  const profile = await learner();
  const idempotencyKey = randomUUID();
  const attempts = await Promise.all(['a', 'b', 'c'].map((entry) => httpFetch(apiUrl + '/training/attempts', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ learnerId: profile.id, puzzleId: white, cycleId: null,
      move: 'h5f7', idempotencyKey: entry === 'c' ? randomUUID() : idempotencyKey }),
  })));
  const replies = await Promise.all(attempts.map(async (response) => ({ status: response.status, data: await response.json() })));
  // Either key may win the row lock, but no second cycle can be completed.
  const successes = replies.filter((reply) => reply.status === 200);
  assert.ok(successes.length >= 1);
  for (const result of successes) assert.deepEqual(result.data, successes[0].data);
  for (const result of replies.filter((reply) => reply.status !== 200)) {
    assert.equal(result.status, 409);
    assert.equal(result.data.code, 'stale_cycle');
  }
  assert.equal((await client.puzzleReview.findFirstOrThrow({ where: { learnerId: profile.id } })).stage, 1);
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
    await client.$executeRawUnsafe('CREATE TRIGGER fail_training_review BEFORE INSERT ON "PuzzleReview" FOR EACH ROW EXECUTE FUNCTION fail_training_review()');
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
