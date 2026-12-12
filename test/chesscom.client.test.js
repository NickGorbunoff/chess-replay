import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { ChessComClient, ChessComError } from '../dist/games/chesscom/chesscom.client.js';

const fixture = (name) =>
  JSON.parse(readFileSync(new URL(`./fixtures/chesscom/${name}.json`, import.meta.url), 'utf8'));
const index = fixture('archives');
const month = fixture('month');
const [game] = month.games;
const player = 'maple_knight';
const playerUrl = `https://api.chess.com/pub/player/${player}/games`;
const userAgent = 'ChessReplay-test/0.1 (contact: test@example.test)';

function mockClient(responses, options = {}) {
  const calls = [];
  const client = new ChessComClient({ userAgent, ...options }, async (url, init) => {
    calls.push({ url, init });
    const response = responses[calls.length - 1];
    if (typeof response === 'function') return response(init);
    if (response instanceof Response) return response;
    return Response.json(response);
  });
  return { client, calls };
}

function expectCode(code, message) {
  return (error) => {
    assert.ok(error instanceof ChessComError);
    assert.equal(error.code, code);
    if (message) assert.match(error.message, message);
    return true;
  };
}

test('loads and validates the archive index and monthly games with a normalized username', async () => {
  const { client, calls } = mockClient([index, month]);

  assert.deepEqual(await client.getArchiveMonths('  MAPLE_Knight  '), [
    '2026/12',
    '2026/11',
    '2026/10',
  ]);
  const games = await client.getMonthlyGames(' MAPLE_Knight ', '2026/11');
  assert.equal(games[0].white.username, player);
  assert.equal(games[0].black.username, 'river_bishop');
  assert.equal(games[0].pgn, game.pgn);
  assert.deepEqual(
    calls.map(({ url }) => url),
    [`${playerUrl}/archives`, `${playerUrl}/2026/11`],
  );
  assert.equal(calls[0].init.headers.get('User-Agent'), userAgent);
  assert.equal(calls[0].init.headers.get('Accept'), 'application/json');
  assert.equal(calls[0].init.redirect, 'manual');
});

test('rejects invalid input without making an HTTP request', async () => {
  const { client, calls } = mockClient([]);
  await assert.rejects(client.findLatestEligibleGame('../other'), RangeError);
  await assert.rejects(client.getMonthlyGames(player, '2026/13'), RangeError);
  assert.equal(calls.length, 0);
});

test('limits streamed decoded bytes at the exact boundary and keeps the next request usable', async () => {
  const json = JSON.stringify(index);
  const bytes = Buffer.byteLength(json);
  const { client } = mockClient(
    [new Response(json), new Response(json + ' '), new Response(json)],
    {
      maxIndexBytes: bytes,
    },
  );
  assert.equal((await client.getArchiveMonths(player)).length, 3);
  await assert.rejects(
    client.getArchiveMonths(player),
    expectCode('invalid_upstream_response', /size limit/),
  );
  assert.equal((await client.getArchiveMonths(player)).length, 3);
});

test('uses decoded byte size for a compressed, chunked archive response', async (t) => {
  const json = JSON.stringify(month);
  const body = gzipSync(json);
  const maxArchiveBytes = Buffer.byteLength(json) - 1;
  assert.ok(body.length < maxArchiveBytes);
  const server = createServer((_request, response) => {
    response.setHeader('content-encoding', 'gzip');
    response.write(body.subarray(0, 10));
    response.end(body.subarray(10));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const localUrl = `http://127.0.0.1:${server.address().port}`;
  const client = new ChessComClient({ userAgent, maxArchiveBytes }, (_url, init) =>
    fetch(localUrl, init),
  );
  await assert.rejects(
    client.getMonthlyGames(player, '2026/11'),
    expectCode('invalid_upstream_response', /size limit/),
  );
});

test('rejects oversized UTF-8 PGN and preserves a PGN exactly at the boundary', async () => {
  const pgn = game.pgn + ' {é}';
  const maxPgnBytes = Buffer.byteLength(pgn);
  const { client } = mockClient(
    [{ games: [{ ...game, pgn: pgn + ' ' }] }, { games: [{ ...game, pgn }] }],
    { maxPgnBytes },
  );
  await assert.rejects(
    client.getMonthlyGames(player, '2026/11'),
    expectCode('invalid_upstream_response', /PGN exceeded/),
  );
  assert.equal((await client.getMonthlyGames(player, '2026/11'))[0].pgn, pgn);
});

test('chooses the latest eligible game from unsorted data and breaks ties by source ID', async () => {
  const newer = { ...game, end_time: game.end_time + 10, time_class: 'blitz' };
  const lowerId = '12345678-0000-4000-8000-123456789abc';
  const tied = {
    ...newer,
    uuid: lowerId,
    url: 'https://www.chess.com/game/live/789',
    time_class: 'bullet',
  };
  const games = [newer, { ...game, end_time: game.end_time - 1 }, tied];
  for (const order of [games, games.toReversed()]) {
    const { client, calls } = mockClient([index, { games: order }]);
    assert.deepEqual(await client.findLatestEligibleGame(player), {
      kind: 'found',
      game: {
        provider: 'chess.com',
        externalGameId: lowerId,
        sourceUrl: tied.url,
        pgn: tied.pgn,
        whiteUsername: player,
        blackUsername: 'river_bishop',
        endedAt: new Date(tied.end_time * 1000),
      },
    });
    assert.equal(calls[1].url, `${playerUrl}/2026/12`);
    assert.equal(calls.length, 2);
  }
});

test('filters daily, variants, missing PGN and games without the player', async () => {
  const games = [
    { ...game, time_class: 'daily', end_time: game.end_time + 1 },
    { ...game, rules: 'chess960', end_time: game.end_time + 2 },
    { ...game, pgn: undefined, end_time: game.end_time + 3 },
    { ...game, pgn: '  ', end_time: game.end_time + 4 },
    { ...game, white: { username: 'other_player' }, end_time: game.end_time + 5 },
    game,
  ];
  const { client } = mockClient([index, { games }]);
  const result = await client.findLatestEligibleGame(player);
  assert.equal(result.kind, 'found');
  assert.equal(result.game.externalGameId, game.uuid.toLowerCase());
  assert.equal(result.game.endedAt.getTime(), game.end_time * 1000);
});

test('continues past empty and ineligible months and uses the canonical URL without a UUID', async () => {
  const withoutUuid = {
    ...game,
    uuid: undefined,
    white: game.black,
    black: game.white,
    url: 'http://chess.com/live/game/123456789/?ref=archive#game',
  };
  const { client, calls } = mockClient([
    index,
    { games: [] },
    { games: [{ ...game, url: 'https://www.chess.com/game/live/987654321', time_class: 'daily' }] },
    {
      games: [withoutUuid],
    },
  ]);

  const result = await client.findLatestEligibleGame(player);
  assert.equal(result.kind, 'found');
  assert.equal(result.game.sourceUrl, 'https://www.chess.com/game/live/123456789');
  assert.equal(result.game.externalGameId, `url:${result.game.sourceUrl}`);
  assert.equal(result.game.blackUsername, player);
  assert.deepEqual(
    calls.map(({ url }) => url),
    [
      `${playerUrl}/archives`,
      `${playerUrl}/2026/12`,
      `${playerUrl}/2026/11`,
      `${playerUrl}/2026/10`,
    ],
  );
});

test('distinguishes an empty or exhausted archive index from a scan stopped at the limit', async () => {
  const empty = mockClient([{ archives: [] }]);
  assert.deepEqual(await empty.client.findLatestEligibleGame(player), {
    kind: 'no_eligible_games',
  });
  assert.equal(empty.calls.length, 1);

  const exhausted = mockClient([{ archives: [index.archives[0]] }, { games: [] }], {
    maxArchives: 1,
  });
  assert.deepEqual(await exhausted.client.findLatestEligibleGame(player), {
    kind: 'no_eligible_games',
  });

  const limited = mockClient([index, { games: [] }], { maxArchives: 1 });
  await assert.rejects(
    limited.client.findLatestEligibleGame(player),
    expectCode('archive_scan_limit_reached'),
  );
  assert.equal(limited.calls.length, 2);
});

test('rejects malformed or unexpected upstream payloads', async () => {
  const invalidIndexes = [
    new Response('not json'),
    { archives: 'invalid' },
    { archives: [17] },
    { archives: ['https://example.test/pub/player/maple_knight/games/2026/11'] },
    { archives: ['https://api.chess.com/pub/player/other/games/2026/11'] },
  ];
  for (const response of invalidIndexes) {
    await assert.rejects(
      mockClient([response]).client.getArchiveMonths(player),
      expectCode('invalid_upstream_response'),
    );
  }

  const invalidMonths = [
    { games: null },
    { games: [null] },
    { games: [{ ...game, end_time: '1795373120' }] },
    { games: [{ ...game, white: {} }] },
    { games: [{ ...game, uuid: 'unknown' }] },
    { games: [{ ...game, url: 'https://example.test/game/live/789' }] },
  ];
  for (const response of invalidMonths) {
    await assert.rejects(
      mockClient([response]).client.getMonthlyGames(player, '2026/11'),
      expectCode('invalid_upstream_response'),
    );
  }
});

test('distinguishes an index 404, a missing listed archive, rate limiting, and upstream 5xx', async () => {
  const indexErrors = [
    [404, 'player_not_found'],
    [429, 'rate_limited'],
    [503, 'upstream_server_error'],
  ];
  for (const [status, code] of indexErrors) {
    const { client } = mockClient([new Response(null, { status })]);
    await assert.rejects(client.findLatestEligibleGame(player), expectCode(code));
  }

  const { client, calls } = mockClient([index, new Response(null, { status: 404 })]);
  await assert.rejects(
    client.findLatestEligibleGame(player),
    expectCode('upstream_http_error', /404/),
  );
  assert.equal(calls.length, 2);
});

test('reports network errors with their original cause', async () => {
  const failure = new TypeError('fetch failed');
  const { client } = mockClient([
    () => {
      throw failure;
    },
  ]);
  await assert.rejects(client.getArchiveMonths(player), (error) => {
    expectCode('network_error')(error);
    return error.cause === failure;
  });
});

test('preserves the HTTP error and keeps the request queue open if cancelling a body fails', async () => {
  const failure = new Error('body cancellation failed');
  const body = new ReadableStream({
    cancel() {
      throw failure;
    },
  });
  const { client } = mockClient([new Response(body, { status: 429 }), index]);
  await assert.rejects(client.getArchiveMonths(player), (error) => {
    expectCode('rate_limited')(error);
    return error.cause === failure;
  });
  assert.ok((await client.getArchiveMonths(player)).length > 0);
});

test('aborts a slow response body at the per-request timeout', async () => {
  const { client } = mockClient(
    [
      ({ signal }) =>
        new Response(
          new ReadableStream({
            start(controller) {
              void delay(1_000, undefined, { signal }).then(
                () => controller.close(),
                (error) => controller.error(error),
              );
            },
          }),
        ),
    ],
    { requestTimeoutMs: 20, deadlineMs: 1_000 },
  );

  await assert.rejects(
    client.getArchiveMonths(player),
    expectCode('request_timeout', /request timed out/),
  );
});

test('uses one deadline for the index and sequential monthly requests', async () => {
  let indexSignal;
  const { client, calls } = mockClient(
    [
      async ({ signal }) => {
        await delay(15);
        indexSignal = signal;
        return Response.json(index);
      },
      ({ signal }) => {
        assert.equal(indexSignal?.aborted, false);
        return delay(1_000, undefined, { signal });
      },
      { games: [] },
    ],
    { requestTimeoutMs: 1_000, deadlineMs: 120 },
  );

  await assert.rejects(
    client.findLatestEligibleGame(player),
    expectCode('request_timeout', /overall deadline/),
  );
  assert.equal(calls.length, 2);
  assert.equal(indexSignal.aborted, true);
});

test('returns only games from fully read archives when the overall deadline interrupts a batch', async () => {
  const { client } = mockClient(
    [index, month, ({ signal }) => delay(1_000, undefined, { signal })],
    { requestTimeoutMs: 1_000, deadlineMs: 100 },
  );
  const result = await client.findRecentEligibleGames(player, 2);
  assert.equal(result.scanStatus, 'deadline_reached');
  assert.deepEqual(
    result.games.map((game) => game.externalGameId),
    [game.uuid.toLowerCase()],
  );
});

test('serializes archive requests across simultaneous scans on the same client', async () => {
  let active = 0;
  let peak = 0;
  const requests = [];
  const client = new ChessComClient({ userAgent }, async (url) => {
    requests.push(url);
    peak = Math.max(peak, ++active);
    await delay(5);
    active--;
    return Response.json(url.endsWith('/archives') ? index : month);
  });
  const results = await Promise.all([
    client.findRecentEligibleGames(player, 1),
    client.findRecentEligibleGames(player, 1),
  ]);
  assert.equal(peak, 1);
  assert.equal(requests.length, 4);
  assert.ok(
    results.every((result) => result.scanStatus === 'complete' && result.games.length === 1),
  );
});

test('skips unfinished and contradictory PGNs and finds a completed game with trailing comments', async () => {
  const games = [
    { ...game, pgn: '1. e4 *' },
    { ...game, pgn: '[Result "0-1"]\n\n1. e4 e5 1-0' },
    { ...game, pgn: '[Result "1-0"]\n\n1. e4 *' },
    { ...game, pgn: '1. e4 e5', end_time: game.end_time },
    { ...game, end_time: undefined },
    { ...game, end_time: 0 },
  ];
  const completed = {
    ...game,
    pgn: game.pgn + '{The result stands. *}\n; trailing note\n% metadata\n',
  };
  const { client, calls } = mockClient([index, { games }, { games: [completed] }]);
  const result = await client.findRecentEligibleGames(player, 1);
  assert.equal(result.scanStatus, 'complete');
  assert.equal(result.games[0].pgn, completed.pgn);
  assert.equal(calls.at(-1).url, `${playerUrl}/2026/11`);

  const allUnfinished = mockClient([{ archives: [index.archives[0]] }, { games }]);
  assert.deepEqual(await allUnfinished.client.findRecentEligibleGames(player, 1), {
    games: [],
    scanStatus: 'complete',
  });
});

test('one archive uses one slot per canonical game and prefers its UUID', async () => {
  const older = {
    ...game,
    uuid: undefined,
    url: 'https://www.chess.com/game/live/902',
    end_time: game.end_time - 1,
  };
  const alias = {
    ...game,
    uuid: undefined,
    url: 'http://chess.com/live/game/123456789?ref=archive',
  };
  for (const duplicates of [
    [alias, game],
    [game, alias],
  ]) {
    const { client } = mockClient([index, { games: [...duplicates, older] }]);
    const { games } = await client.findRecentEligibleGames(player, 2);
    assert.deepEqual(
      games.map(({ externalGameId }) => externalGameId),
      [game.uuid.toLowerCase(), `url:${older.url}`],
    );
  }
});

test('reconciles aliases across fetched archives before counting unique games', async () => {
  const urlA = 'https://www.chess.com/game/live/9001';
  const urlB = 'https://www.chess.com/game/live/9002';
  const other = {
    ...game,
    uuid: undefined,
    url: 'https://www.chess.com/game/live/9003',
    end_time: game.end_time - 2,
  };
  for (const reverse of [false, true]) {
    const first = { ...game, url: urlA, uuid: reverse ? game.uuid : undefined };
    const second = {
      ...game,
      url: urlB,
      uuid: reverse ? undefined : game.uuid,
      end_time: game.end_time - 1,
    };
    const bridge = {
      ...game,
      url: reverse ? urlB : urlA,
      uuid: game.uuid,
      end_time: game.end_time - 1,
    };
    const { client, calls } = mockClient([
      index,
      { games: [first] },
      { games: [second, bridge, other] },
    ]);
    const result = await client.findRecentEligibleGames(player, 2);
    assert.deepEqual(
      result.games.map((item) => item.externalGameId),
      [game.uuid.toLowerCase(), `url:${other.url}`],
    );
    assert.equal(result.games[0].sourceUrl, urlA);
    assert.equal(result.games[0].pgn, first.pgn);
    assert.deepEqual(result.games[0].aliases, [urlB]);
    assert.equal(calls.length, 3);
  }
});

test('rejects conflicting UUID mappings across archives', async () => {
  const { client } = mockClient([
    index,
    { games: [game] },
    { games: [{ ...game, uuid: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' }] },
  ]);
  await assert.rejects(
    client.findRecentEligibleGames(player, 2),
    expectCode('invalid_upstream_response', /conflicting UUIDs/),
  );
});

test('does not fetch older archives after reaching the unique game limit', async () => {
  const { client, calls } = mockClient([index, { games: [game] }]);
  assert.equal((await client.findRecentEligibleGames(player, 1)).games.length, 1);
  assert.equal(calls.length, 2);
});
