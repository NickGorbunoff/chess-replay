import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AnalyzerError } from '../dist/analysis/analysis-contract.js';
import { readBackgroundConfig } from '../dist/background/background-config.js';
import {
  canRetry,
  executionFailure,
  jobId,
  readDelivery,
  retryDelayMs,
} from '../dist/background/job.js';

const operationId = '022cd4ef-6d63-4e8d-a02c-003f434c5f58';

test('validates the job protocol and uses stable identities scoped to one delivery', () => {
  const valid = { version: 1, operationId, delivery: 0 };
  assert.deepEqual(readDelivery({ ...valid, unused: 'ignored' }), valid);
  assert.equal(jobId(valid), `${operationId}-0`);
  assert.notEqual(jobId(valid), jobId({ ...valid, delivery: 1 }));
  for (const invalid of [
    null,
    {},
    { ...valid, version: 2 },
    { ...valid, operationId: 'other' },
    { ...valid, delivery: -1 },
    { ...valid, delivery: '1' },
    { ...valid, delivery: 2_147_483_648 },
  ]) {
    assert.equal(readDelivery(invalid), undefined);
  }
});

test('classifies errors and caps exponential backoff with jitter', () => {
  assert.equal(executionFailure(new AnalyzerError('invalid_pgn')), 'invalid_pgn');
  for (const code of [
    'invalid_pgn',
    'invalid_configuration',
    'invalid_analyzer_output',
    'analyzer_output_limit',
  ]) {
    assert.equal(canRetry(code), false);
  }
  for (const code of [
    'database_error',
    'analyzer_timeout',
    'analyzer_unavailable',
    'worker_interrupted',
  ]) {
    assert.equal(canRetry(code), true);
  }
  assert.equal(retryDelayMs(2_000, 1, 0), 1600);
  assert.equal(retryDelayMs(2_000, 2, 0.5), 3600);
  assert.equal(retryDelayMs(60_000, 10, 1), 300000);
});

test('validates worker configuration and uses conservative defaults', () => {
  const defaults = readBackgroundConfig({});
  assert.equal(defaults.analysisConcurrency, 1);
  assert.equal(defaults.generationConcurrency, 1);
  assert.equal(defaults.attempts, 3);
  assert.throws(() => readBackgroundConfig({ REDIS_URL: 'https://localhost' }), /REDIS_URL/);
  assert.throws(() => readBackgroundConfig({ QUEUE_PREFIX: 'bad:prefix' }), /QUEUE_PREFIX/);
  assert.throws(() => readBackgroundConfig({ JOB_MAX_ATTEMPTS: '11' }), /JOB_MAX_ATTEMPTS/);
});
