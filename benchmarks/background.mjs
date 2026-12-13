import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { distribution, uuid } from './http.mjs';

const requireApp = createRequire('/app/package.json');
const { Client } = requireApp('pg');
const { Queue } = requireApp('bullmq');
const { Redis } = requireApp('ioredis');
const pg = new Client({ connectionString: process.env.DATABASE_URL, statement_timeout: 10000 });
const redis = new Redis(process.env.REDIS_URL, {
  maxRetriesPerRequest: null,
  connectTimeout: 2000,
  commandTimeout: 5000,
  retryStrategy: (attempt) => (attempt <= 2 ? 200 : null),
});
redis.on('error', (error) => console.error(`Benchmark Redis client: ${error.message}`));
const queues = ['game-analysis', 'puzzle-generation'].map(
  (name) => new Queue(name, { connection: redis, prefix: process.env.QUEUE_PREFIX }),
);
const pgn = readFileSync('/benchmark-fixtures/short-mate.pgn', 'utf8').replace('Qxf7#', 'Qh3');
const size = 3;

async function submit(path, body) {
  const response = await fetch(`http://api:3000${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });
  const data = await response.json();
  assert.equal(response.status, 202, JSON.stringify(data));
  return data.id;
}

const cpu = () =>
  Number(/^usage_usec (\d+)/m.exec(readFileSync('/sys/fs/cgroup/cpu.stat', 'utf8'))[1]);
const memory = () => Number(readFileSync('/sys/fs/cgroup/memory.current', 'utf8'));
async function phase(name, submitJobs, getJobs, queue) {
  const idleBytes = memory();
  const cpuBefore = cpu();
  let peakBytes = idleBytes;
  const timer = setInterval(() => {
    peakBytes = Math.max(peakBytes, memory());
  }, 25);
  const started = performance.now();
  let jobs;
  let wallMs;
  try {
    const ids = await submitJobs();
    while (performance.now() - started < 45000) {
      jobs = await getJobs(ids);
      if (
        jobs.length === size &&
        jobs.every(({ status }) => ['COMPLETED', 'FAILED'].includes(status))
      )
        break;
      await delay(50);
    }
    wallMs = performance.now() - started;
    assert.equal(jobs.length, size);
    assert(
      jobs.every(({ status, attempts }) => status === 'COMPLETED' && attempts === 1),
      JSON.stringify(jobs),
    );
  } finally {
    clearInterval(timer);
  }
  const cpuMs = (cpu() - cpuBefore) / 1000;
  const samples = [];
  for (const row of jobs) {
    const id = `${row.id}-${row.delivery}`;
    let job = await queue.getJob(id);
    for (let retry = 0; retry < 20 && !job?.finishedOn; retry++) {
      await delay(50);
      job = await queue.getJob(id);
    }
    assert(job?.processedOn && job.finishedOn, `Missing BullMQ completion timestamps for ${id}`);
    samples.push({
      dispatchMs: job.timestamp - row.createdAt,
      brokerWaitMs: job.processedOn - job.timestamp,
      waitMs: row.startedAt - row.createdAt,
      executionMs: row.completedAt - row.startedAt,
      brokerExecutionMs: job.finishedOn - job.processedOn,
      ...(row.createdCount == null
        ? {}
        : { created: row.createdCount, candidates: row.totalCount, reviews: row.reviewCount }),
    });
  }
  return { name, wallMs, cpuMs, peakBytes, idleBytes, samples };
}

async function operations(ids, kind) {
  const { rows } = await pg.query(
    `SELECT o.*, count(i.ply) FILTER (WHERE i.outcome = 'CREATED')::int AS "createdCount",
                 count(i.ply) FILTER (WHERE i.review)::int AS "reviewCount"
     FROM "BackgroundOperation" o LEFT JOIN "GenerationItem" i ON i."operationId" = o.id
     WHERE o.kind = $2 AND ${kind === 'ANALYSIS' ? 'o."analysisId"' : 'o.id'} = ANY($1::uuid[])
     GROUP BY o.id`,
    [ids, kind],
  );
  return rows.map(({ createdCount, ...row }) => ({
    ...row,
    ...(kind === 'GENERATION' ? { createdCount } : {}),
  }));
}

try {
  await pg.connect();
  const analyses = [];
  const generations = [];
  for (let round = 0; round < 4; round++) {
    const gameIds = [];
    for (let i = 0; i < size; i++) {
      const key = `benchmark-worker-${round}-${i}`;
      const id = uuid(key);
      await pg.query(
        `INSERT INTO "Game" (id, provider, "externalGameId", "sourceUrl", pgn,
        "whiteUsername", "blackUsername", "endedAt", "updatedAt")
        VALUES ($1,'chesscom',$2,'https://www.chess.com/game/live/1',$3,'workerwhite','workerblack',now(),now())`,
        [id, key, pgn],
      );
      gameIds.push(id);
    }
    let analysisIds;
    const analysis = await phase(
      'analysis',
      async () => {
        analysisIds = await Promise.all(
          gameIds.map((id) =>
            submit(`/games/${id}/analyze`, {
              scope: 'white',
              settings: { depth: 12, max_positions: 4 },
            }),
          ),
        );
        return analysisIds;
      },
      (ids) => operations(ids, 'ANALYSIS'),
      queues[0],
    );
    const generation = await phase(
      'generation',
      () =>
        Promise.all(
          analysisIds.map((id) =>
            submit(`/analyses/${id}/puzzles/generate`, { afterPly: 6, limit: 1 }),
          ),
        ),
      (ids) => operations(ids, 'GENERATION'),
      queues[1],
    );
    if (round > 0) {
      analyses.push(analysis);
      generations.push(generation);
    }
  }
  for (const batches of [analyses, generations]) {
    const samples = batches.flatMap((batch) => batch.samples);
    const timings = Object.fromEntries(
      ['dispatchMs', 'brokerWaitMs', 'waitMs', 'executionMs', 'brokerExecutionMs'].map((key) => [
        key,
        distribution(samples.map((sample) => sample[key])),
      ]),
    );
    const sum = (key) => batches.reduce((total, batch) => total + batch[key], 0);
    console.log(
      JSON.stringify({
        name: batches[0].name,
        n: samples.length,
        errors: 0,
        timings,
        jobsPerSecond: (samples.length * 1000) / sum('wallMs'),
        cpuPercentOneCore: (sum('cpuMs') * 100) / sum('wallMs'),
        peakBytes: Math.max(...batches.map((batch) => batch.peakBytes)),
        batches,
      }),
    );
  }
} finally {
  await Promise.all(queues.map((queue) => queue.close()));
  redis.disconnect();
  await pg.end();
}
