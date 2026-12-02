import 'reflect-metadata';

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { NestFactory } from '@nestjs/core';
import pg from 'pg';
import { AppModule } from '../dist/app.module.js';
import { DatabaseService } from '../dist/database/database.service.js';
import { GamesRepository } from '../dist/games/games.repository.js';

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
    provider: 'chess.com',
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
  mockArchives(username, { '2026/11': [{ ...entry, pgn: 'changed', black: { username: 'replacement' } }] });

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
