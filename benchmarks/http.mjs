import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

export function uuid(key) {
  const digest = createHash('md5').update(key).digest('hex');
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20)}`;
}

export function distribution(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return Object.fromEntries(
    [50, 95, 99].map((p) => [`p${p}`, sorted[Math.ceil((p / 100) * sorted.length) - 1] ?? null]),
  );
}

export async function request(path, body) {
  const response = await fetch(new URL(path, 'http://127.0.0.1:3000'), {
    signal: AbortSignal.timeout(10_000),
    ...(body === undefined
      ? {}
      : {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        }),
  });
  const raw = await response.text();
  let json;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new Error(`Invalid JSON for ${response.status} ${path}`, { cause: error });
  }
  return { status: response.status, json, bytes: Buffer.byteLength(raw) };
}

export async function checked(path, body, status = 200) {
  const response = await request(path, body);
  assert.equal(response.status, status, `${path}: ${JSON.stringify(response.json)}`);
  return response.json;
}
