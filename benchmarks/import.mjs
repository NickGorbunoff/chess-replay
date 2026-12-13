import assert from 'node:assert/strict';
import { distribution, request } from './http.mjs';

const samples = [];
for (let run = 0; run <= 10; run++) {
  const started = performance.now();
  const { status, json, bytes } = await request('/games/import', {
    username: `benchimport${String(run).padStart(2, '0')}`,
    limit: 20,
  });
  const ms = performance.now() - started;
  assert.equal(status, 200, JSON.stringify(json));
  assert.equal(json.importedCount, 20);
  assert.equal(json.selectedCount, 20);
  assert.equal(json.scanStatus, 'complete');
  if (run > 0) samples.push({ ms, bytes });
}
const times = samples.map(({ ms }) => ms);
const elapsed = times.reduce((a, b) => a + b);
console.log(
  JSON.stringify({
    n: samples.length,
    errors: 0,
    gamesPerImport: 20,
    ms: distribution(times),
    bytes: distribution(samples.map(({ bytes }) => bytes)),
    importsPerSecond: (1000 * samples.length) / elapsed,
    gamesPerSecond: (20_000 * samples.length) / elapsed,
    samples,
  }),
);
