import assert from 'node:assert/strict';
import { checked, distribution, request, uuid } from './http.mjs';

const [sizeArg, mode, selection] = process.argv.slice(2);
const size = Number(sizeArg);
assert([1000, 10000, 50000].includes(size));
assert([undefined, 'discover', 'measure'].includes(mode));

const learner = uuid('benchmark-learner');
assert([undefined, 'training'].includes(selection));
const training = [
  ['training queue', `/training/queue?learnerId=${learner}&limit=20`],
  ['training progress', `/training/progress?learnerId=${learner}`],
];
const events = [...training];
if (selection !== 'training') {
  const list = '/games?username=benchplayer&limit=20';
  const first = await checked(list);
  assert(first.nextCursor);
  events.unshift(
    ['games first', list],
    ['games cursor', `${list}&cursor=${encodeURIComponent(first.nextCursor)}`],
    ['game details', `/games/${uuid('game-5')}`],
    ['analysis status', `/analyses/${uuid('analysis-5')}`],
    ['generation status', `/puzzle-generations/${uuid('generation-5')}`],
  );
  events.push(['move validation', `/puzzles/${uuid('puzzle-5')}/check`, { move: 'h5f7' }]);
}

for (const [name, path, body] of events) {
  const response = await checked(path, body);
  if (name === 'training progress') assert.equal(response.totalPuzzles, size / 5);
  if (name === 'training queue') assert.equal(response.puzzles.length, 20);
  if (name === 'move validation') assert.equal(response.outcome, 'correct');
  if (mode === 'discover') continue;

  for (const clients of [1, 5, 10]) {
    const samples = [];
    let totalMs = 0;
    async function run(count, retain) {
      let next = 0;
      const start = performance.now();
      await Promise.all(
        Array.from({ length: clients }, async () => {
          while (next++ < count) {
            const started = performance.now();
            let result;
            try {
              const { status, json, bytes } = await request(path, body);
              result = { status, code: json.code, bytes };
            } catch (error) {
              result = { status: 0, code: error.message, bytes: 0 };
            }
            if (retain) samples.push({ ...result, ms: performance.now() - started });
          }
        }),
      );
      if (retain) totalMs += performance.now() - start;
    }
    await run(clients * 2, false);
    const perRound = body ? 20 : 100;
    for (let round = 0; round < 3; round++) await run(perRound, true);

    const success = samples.filter(({ status }) => status === 200);
    const errors = {};
    for (const { status, code } of samples.filter(({ status }) => status !== 200)) {
      const key = `${status} ${code ?? ''}`.trim();
      errors[key] = (errors[key] ?? 0) + 1;
    }
    console.log(
      JSON.stringify({
        size,
        name,
        clients,
        rounds: 3,
        n: samples.length,
        success: success.length,
        errors,
        errorRate: (samples.length - success.length) / samples.length,
        rps: (samples.length * 1000) / totalMs,
        goodput: (success.length * 1000) / totalMs,
        ms: distribution(success.map(({ ms }) => ms)),
        allMs: distribution(samples.map(({ ms }) => ms)),
        bytes: distribution(success.map(({ bytes }) => bytes)),
      }),
    );
  }
}
