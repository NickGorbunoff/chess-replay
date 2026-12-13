import { expect, test } from '@playwright/test';
import { isolateBrowser, rejectUnexpectedTraffic } from './network';
import { testApiPrefix, testOrigin } from './test-server';
import {
  analysis,
  analysisId,
  blackPuzzle,
  game,
  gameId,
  generation,
  mateExplanation,
  pgn,
  puzzle,
  puzzleId,
  trainingLearner,
  trainingStats,
  newTrainingPuzzle,
  dueTrainingPuzzle,
  trainingCycle,
  date,
} from '../src/test/fixtures';

test('imports, replays, generates and solves a puzzle across desktop and touch layouts', async ({
  page,
}, testInfo) => {
  let analyzed = false;
  const checks: string[] = [];
  const rejected: string[] = [];
  await isolateBrowser(page.context(), rejected);
  await page.route(`${testOrigin}${testApiPrefix}/**`, async (route) => {
    const url = new URL(route.request().url());
    const pathname = '/api' + url.pathname.slice(testApiPrefix.length);
    const body = route.request().postDataJSON();
    if (pathname === '/api/dashboard/summary')
      return route.fulfill({ json: { games: 1, puzzles: 2 } });
    if (pathname === '/api/games/import') {
      expect(body).toEqual({ username: 'hikaru', limit: 20 });
      return route.fulfill({
        json: {
          username: 'hikaru',
          selectedCount: 1,
          importedCount: 1,
          existingCount: 0,
          gameIds: [gameId],
          scanStatus: 'complete',
        },
      });
    }
    if (pathname === '/api/games')
      return route.fulfill({
        json: { games: [{ ...game, latestAnalysisStatus: null }], nextCursor: null },
      });
    if (pathname === `/api/games/${gameId}`) return route.fulfill({ json: { ...game, pgn } });
    if (pathname.endsWith('/analyses')) return route.fulfill({ json: analyzed ? [analysis] : [] });
    if (pathname.endsWith('/analyze')) {
      analyzed = true;
      return route.fulfill({
        status: 202,
        json: {
          id: analysisId,
          status: 'QUEUED',
          durationMs: null,
          mistakeCount: 0,
          reused: false,
          statusUrl: `/analyses/${analysisId}`,
        },
      });
    }
    if (pathname.endsWith('/puzzle-generations')) return route.fulfill({ json: [] });
    if (pathname.endsWith('/generate')) {
      expect(body).toEqual({ all: true });
      return route.fulfill({
        status: 202,
        json: {
          ...generation,
          status: 'QUEUED',
          totalCount: 0,
          processedCount: 0,
          createdCount: 0,
          reviewCount: 0,
        },
      });
    }
    if (pathname === `/api/puzzle-generations/${generation.id}`)
      return route.fulfill({
        json: {
          ...generation,
          totalCount: 1,
          processedCount: 1,
          createdCount: 1,
          reviewCount: 0,
          puzzleIds: [puzzleId],
        },
      });
    if (pathname === `/api/analyses/${analysisId}`) return route.fulfill({ json: analysis });
    if (pathname === '/api/puzzles')
      return route.fulfill({ json: { puzzles: [puzzle, blackPuzzle], nextCursor: null } });
    if (pathname === '/api/learners') return route.fulfill({ json: trainingLearner });
    if (pathname === '/api/training/progress') return route.fulfill({ json: trainingStats });
    if (pathname === '/api/training/queue') {
      return route.fulfill({
        json: { puzzles: [newTrainingPuzzle, dueTrainingPuzzle], nextCursor: null },
      });
    }
    if (pathname === `/api/training/puzzles/${puzzleId}/hints`) {
      expect(body).toEqual({ level: 3, learnerId: trainingLearner.id, attemptId: trainingCycle });
      return route.fulfill({ json: { level: 3, hintLevel: 0, explanation: mateExplanation } });
    }
    if (pathname === '/api/training/attempts') {
      if (
        typeof body !== 'object' ||
        body === null ||
        !('move' in body) ||
        typeof body.move !== 'string'
      ) {
        throw new Error('Expected a move');
      }
      expect(body).toHaveProperty('idempotencyKey');
      expect(body).toHaveProperty('cycleId', checks.length ? trainingCycle : null);
      checks.push(body.move);
      const correct = body.move === 'h5f7';
      return route.fulfill({
        json: {
          id: trainingCycle,
          correct,
          outcome: correct ? 'CORRECT' : 'INCORRECT',
          attemptedAt: date,
          hintLevel: 0,
          stage: correct ? 1 : 0,
          cycleId: trainingCycle,
          nextReviewAt: correct ? '2026-12-06T13:00:00.000Z' : date,
          status: correct ? 'scheduled' : 'due',
        },
      });
    }
    return rejectUnexpectedTraffic(route, rejected);
  });

  await page.goto('/');
  await page.getByLabel('Chess.com username').fill('HIKARU');
  await page.getByRole('button', { name: 'Import games' }).click();
  await expect(page.getByText('1 imported · 0 already stored')).toBeVisible();
  await page
    .getByRole('navigation', { name: 'Main navigation' })
    .getByRole('link', { name: 'Games' })
    .click();
  await page.getByRole('link', { name: 'Open game: hikaru vs opponent' }).click();
  await page.getByRole('button', { name: 'Next move' }).click();
  await expect(page.getByText('Move 1 · e4')).toBeVisible();
  await page.getByRole('button', { name: 'Start analysis' }).click();
  await expect(page.getByText('Analysis accepted.')).toBeVisible();
  await page.getByRole('button', { name: 'Generate exercises' }).click();
  await expect(page.getByText(/1 created · 0 existing · 0 for review/)).toBeVisible();
  await page.getByRole('link', { name: /Go to training/ }).click();
  const board = page
    .getByRole('region', { name: 'Puzzle board' })
    .getByRole('group', { name: 'Chessboard, white at bottom' });
  await expect(board).toBeVisible();
  expect(await board.evaluate((element) => element.getBoundingClientRect().width)).toBeGreaterThan(
    300,
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    await page.evaluate(() => innerWidth),
  );

  const h5 = board.locator('[data-square="h5"]');
  const h3 = board.locator('[data-square="h3"]');
  const f7 = board.locator('[data-square="f7"]');
  if (testInfo.project.use.hasTouch) {
    await h5.tap();
    await h3.tap();
  } else {
    const from = await h5.boundingBox();
    const to = await h3.boundingBox();
    if (!from || !to) throw new Error('Expected visible drag squares');
    const x = from.x + from.width / 2;
    const y = from.y + from.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x, y + 8, { steps: 4 });
    await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, { steps: 12 });
    await page.mouse.up();
  }
  await expect(page.getByText(/does not solve this puzzle/)).toBeVisible();
  await expect(h5.locator('[data-piece="wQ"]')).toBeVisible();
  if (testInfo.project.use.hasTouch) {
    await h5.tap();
    await f7.tap();
  } else {
    await h5.click();
    await f7.click();
  }
  await expect(page.getByText(/Correct! You found/)).toBeVisible();
  await expect(page.getByText(/Next review:/)).toBeVisible();
  await expect(f7.locator('[data-piece="wQ"]')).toBeVisible();
  await page.getByRole('button', { name: 'Explain why' }).click();
  await expect(page.getByRole('heading', { name: 'Why this move?' })).toBeVisible();
  await page.getByText('Replay verified line').click();
  await page.getByRole('button', { name: 'Next replay move' }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    await page.evaluate(() => innerWidth),
  );
  expect(checks).toEqual(['h5h3', 'h5f7']);
  await page.getByRole('button', { name: /Next puzzle/ }).click();
  await expect(page.getByRole('group', { name: 'Chessboard, black at bottom' })).toBeVisible();
  expect(rejected, 'Unexpected browser network requests').toEqual([]);
});

test('blocks unmocked API traffic and has no HTTP upstream', async ({ page, request }) => {
  const rejected: string[] = [];
  await isolateBrowser(page.context(), rejected);
  await page.goto('/');
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible();
  const path = testApiPrefix + '/unmatched';
  const blocked = await page.evaluate(async (url) => {
    try {
      await fetch(url);
      return false;
    } catch (error) {
      return error instanceof TypeError;
    }
  }, path);
  expect(blocked).toBe(true);
  const externalBlocked = await page.evaluate(async () => {
    try {
      await fetch('https://unmatched.example.test/blocked');
      return false;
    } catch (error) {
      return error instanceof TypeError;
    }
  });
  expect(externalBlocked).toBe(true);
  expect(rejected).toEqual([
    `GET ${testOrigin}${path}`,
    'GET https://unmatched.example.test/blocked',
  ]);
  expect((await request.get(path)).status()).toBe(502);
});
