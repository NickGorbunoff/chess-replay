import 'reflect-metadata';

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../dist/app.module.js';
import { readEnvironment } from '../dist/config/environment.js';
import { operationLocation } from '../dist/background/operation-location.js';
import { DatabaseService } from '../dist/database/database.service.js';

process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:5432/test';

test('defaults the API bind address to IPv4 loopback and validates explicit addresses', () => {
  const env = { DATABASE_URL: 'postgresql://localhost/chessreplay' };
  assert.equal(readEnvironment(env).host, '127.0.0.1');
  for (const host of ['0.0.0.0', '::1']) {
    assert.equal(readEnvironment({ ...env, API_BIND_ADDRESS: host }).host, host);
  }
  for (const host of ['', 'localhost', '127.0.0.1:3000', 'https://localhost']) {
    assert.throws(() => readEnvironment({ ...env, API_BIND_ADDRESS: host }), /API_BIND_ADDRESS/);
  }
});

async function checkHealth(t, ping) {
  const app = await NestFactory.create(AppModule, { logger: false });
  t.after(() => app.close());
  t.mock.method(app.get(DatabaseService), 'ping', ping);
  await app.listen(0, readEnvironment({ DATABASE_URL: process.env.DATABASE_URL }).host);
  assert.equal(app.getHttpServer().address().address, '127.0.0.1');
  return fetch(new URL('/health', await app.getUrl()));
}

test('GET /health reports ready when the database responds', async (t) => {
  const ping = t.mock.fn(async () => {});
  const response = await checkHealth(t, ping);

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'ok', database: 'up' });
  assert.equal(ping.mock.callCount(), 1);
});

test('operation links retain the public API mount for every registration and retry route', () => {
  const id = '05b1cc4d-f2cc-42db-8f81-47ac12a85ed0';
  for (const [path, segments, collection] of [
    [`/games/${id}/analyze`, 3, 'analyses'],
    [`/analyses/${id}/retry`, 3, 'analyses'],
    [`/analyses/${id}/puzzles/generate`, 4, 'puzzle-generations'],
    [`/puzzle-generations/${id}/retry`, 3, 'puzzle-generations'],
  ]) {
    for (const suffix of ['', '/']) {
      const requestPath = path + suffix + '?ignore=yes';
      const response = {
        req: { url: requestPath },
        setHeader: (name, value) => {
          assert.equal(name, 'Location');
          assert.match(value, /^\.\.\//);
        },
      };
      const location = operationLocation(response, segments, collection, id);
      for (const prefix of ['', '/api', '/demo/chess_api']) {
        const url = new URL(location, 'http://example.test' + prefix + requestPath);
        assert.equal(url.href, `http://example.test${prefix}/${collection}/${id}`);
      }
    }
  }
});

test('GET /health returns 503 when the database check fails', async (t) => {
  const response = await checkHealth(t, async () => {
    throw new Error('database connection failed');
  });

  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { status: 'unavailable', database: 'down' });
});
