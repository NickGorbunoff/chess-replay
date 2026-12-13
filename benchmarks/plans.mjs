import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { distribution } from './http.mjs';

const { Client } = createRequire('/app/package.json')('pg');
const expected = {
  api: {
    'games first': (sql) =>
      sql.includes('ORDER BY g."endedAt" DESC') && !sql.includes('(g."endedAt", g.id) <'),
    'games cursor': (sql) =>
      sql.includes('ORDER BY g."endedAt" DESC') && sql.includes('(g."endedAt", g.id) <'),
    'training queue': (sql) => sql.includes('WITH queue AS') || sql.includes('WITH due AS'),
    'training progress': (sql) => sql.includes('WITH inventory AS'),
    'generation status': (sql) =>
      sql.includes('FROM "public"."BackgroundOperation"') && sql.includes('"id" ='),
  },
  worker: {
    'operations ready': (sql) =>
      sql.includes('FROM "public"."BackgroundOperation"') &&
      sql.includes('ORDER BY "public"."BackgroundOperation"."dispatchAt"'),
    'operations expired': (sql) =>
      sql.includes('FROM "public"."BackgroundOperation"') &&
      sql.includes('ORDER BY "public"."BackgroundOperation"."leaseUntil"'),
  },
};
const component = process.argv[2];
assert(Object.hasOwn(expected, component));
const selection = process.argv[3];
assert(
  selection === undefined || (component === 'api' && ['games', 'training'].includes(selection)),
);
const statements = readFileSync('/tmp/benchmark-sql.jsonl', 'utf8')
  .trim()
  .split('\n')
  .map((line) => JSON.parse(line));
const database = new Client({
  connectionString: process.env.DATABASE_URL,
  statement_timeout: 10000,
});
await database.connect();
try {
  for (const [name, matches] of Object.entries(expected[component])) {
    if (selection && !name.startsWith(selection + ' ')) continue;
    const matched = statements.filter(({ sql }) => matches(sql));
    assert.equal(
      matched.length,
      1,
      `${name}: expected one statement; got ${matched.length}\n${statements.map(({ sql }) => sql).join('\n')}`,
    );
    const [{ sql, values }] = matched;
    const plans = [];
    for (let i = 0; i < 6; i++) {
      const result = await database.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, values);
      if (i > 0) plans.push(result.rows[0]['QUERY PLAN'][0]);
    }
    console.log(
      JSON.stringify({
        name,
        sql,
        values,
        n: plans.length,
        ms: distribution(plans.map((plan) => plan['Execution Time'])),
        plans,
      }),
    );
  }
} finally {
  await database.end();
}
