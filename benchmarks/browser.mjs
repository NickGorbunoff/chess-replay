import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { distribution } from './http.mjs';

const { chromium } = createRequire(new URL('../frontend/package.json', import.meta.url))(
  '@playwright/test',
);
const origin = new URL(process.argv[2]);
assert.equal(origin.protocol, 'http:');
assert.equal(origin.hostname, '127.0.0.1');
const size = Number(process.argv[3]);
assert([1000, 10000, 50000].includes(size));
const selected = size / 5;
const selection = process.argv[4];
assert([undefined, 'dashboard', 'games'].includes(selection));

const browser = await chromium.launch();
try {
  console.log(
    JSON.stringify({ chromium: browser.version(), node: process.version, size, selected }),
  );
  const pages = [
    ['Dashboard', '/'],
    ['Games', '/games'],
  ].filter(([name]) => !selection || name.toLowerCase() === selection);
  for (const [name, path] of pages) {
    const samples = [];
    for (let run = 0; run < 4; run++) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      try {
        await context.route('**/*', (route) =>
          new URL(route.request().url()).origin === origin.origin
            ? route.continue()
            : route.abort(),
        );
        await context.addInitScript(() => {
          performance.setResourceTimingBufferSize(500);
          localStorage.setItem('chessreplay.player', 'benchplayer');
          localStorage.setItem('chessreplay.browser-id', '00000000-0000-4000-8000-000000000001');
        });
        const page = await context.newPage();
        const errors = [];
        page.on('response', (response) => {
          if (!response.ok()) errors.push(`${response.status()} ${response.url()}`);
        });
        page.on('requestfailed', (request) =>
          errors.push(`${request.failure().errorText} ${request.url()}`),
        );
        page.on('pageerror', (error) => errors.push(error.message));
        const start = performance.now();
        await page.goto(new URL(path, origin).href, { waitUntil: 'load' });
        if (name === 'Dashboard') {
          await page
            .getByRole('link', { name: `View games, ${selected} stored` })
            .waitFor({ timeout: 45_000 });
          await page
            .getByRole('link', { name: `Start training, ${selected} ready puzzles` })
            .waitFor();
          await page.getByRole('heading', { name: 'Training progress' }).waitFor();
        } else {
          await page.getByText('Analyzed', { exact: true }).nth(11).waitFor();
        }
        const readyMs = performance.now() - start;
        assert.deepEqual(errors, []);
        const metrics = await page.evaluate(() => {
          const totals = {
            api: { requests: 0, transferred: 0, body: 0 },
            static: { requests: 0, transferred: 0, body: 0 },
          };
          const paths = {};
          for (const entry of [
            ...performance.getEntriesByType('navigation'),
            ...performance.getEntriesByType('resource'),
          ]) {
            if (!/^https?:/.test(entry.name)) continue;
            const path = new URL(entry.name).pathname;
            const api = path.startsWith('/api/');
            const bucket = totals[api ? 'api' : 'static'];
            bucket.requests++;
            bucket.transferred += entry.transferSize;
            bucket.body += entry.encodedBodySize;
            if (api) {
              const group = path.endsWith('/analyses') ? '/api/games/:id/analyses' : path;
              paths[group] = (paths[group] ?? 0) + 1;
            }
          }
          return { ...totals, paths };
        });
        const expected = name === 'Dashboard' ? 3 : 1;
        assert.equal(metrics.api.requests, expected);
        if (run > 0) samples.push({ readyMs, ...metrics });
      } finally {
        await context.close();
      }
    }
    console.log(
      JSON.stringify({
        name,
        n: samples.length,
        errors: 0,
        readyMs: distribution(samples.map((sample) => sample.readyMs)),
        samples,
      }),
    );
  }
} finally {
  await browser.close();
}
