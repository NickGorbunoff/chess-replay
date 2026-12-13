import { appendFileSync, existsSync, readFileSync, watch, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

// Fail closed even if the import benchmark sends an unexpected upstream URL.
const pgn = readFileSync('/benchmark-fixtures/short-mate.pgn', 'utf8');
const fetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.href === 'http://127.0.0.1:3000/health') return fetch(input, init);
  const match = /^\/pub\/player\/(benchimport(\d{2}))\/games\/(archives|2026\/11)$/.exec(
    url.pathname,
  );
  if (url.origin !== 'https://api.chess.com' || !match || url.search) {
    throw new Error(`Unexpected outbound fetch to ${url.origin}${url.pathname}`);
  }
  const [, username, run, resource] = match;
  const path = `https://api.chess.com/pub/player/${username}/games/2026/11`;
  if (resource === 'archives') return Response.json({ archives: [path] });
  return Response.json({
    games: Array.from({ length: 20 }, (_, i) => {
      const id = 9000000 + Number(run) * 100 + i;
      return {
        url: `https://www.chess.com/game/live/${id}`,
        uuid: `00000000-0000-4000-8000-${String(id).padStart(12, '0')}`,
        pgn,
        rules: 'chess',
        time_class: 'rapid',
        end_time: 1793491200 + i,
        white: { username },
        black: { username: 'other_player' },
      };
    }),
  });
};

const { Client } = createRequire('/app/package.json')('pg');
const query = Client.prototype.query;
const captured = new Set();
let capture = false;
watch('/tmp', { persistent: false }, (_event, file) => {
  if (file !== 'benchmark-capture') return;
  const enabled = existsSync('/tmp/benchmark-capture');
  if (enabled && !capture) {
    captured.clear();
    writeFileSync('/tmp/benchmark-sql.jsonl', '');
  }
  capture = enabled;
});
Client.prototype.query = function (config, ...args) {
  const sql = typeof config === 'string' ? config : config.text;
  const values = typeof config === 'string' ? args[0] : config.values;
  if (capture && sql && /^\s*(SELECT|WITH)\b/i.test(sql) && !captured.has(sql)) {
    captured.add(sql);
    appendFileSync('/tmp/benchmark-sql.jsonl', JSON.stringify({ sql, values }) + '\n');
  }
  return query.call(this, config, ...args);
};
