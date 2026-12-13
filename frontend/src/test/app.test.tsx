import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { ChessReplay } from '../app/app';
import { moveUci, readPosition } from '../chess/position';
import { ExplanationPanel } from '../features/training/explanation';
import {
  analysis,
  analysisId,
  blackPuzzle,
  game,
  gameId,
  generation,
  generationId,
  mateExplanation,
  otherGameId,
  pgn,
  promotionFen,
  puzzle,
  puzzleId,
  trainingLearner,
  trainingCycle,
  trainingStats,
  newTrainingPuzzle,
  dueTrainingPuzzle,
  date,
} from './fixtures';

function start(
  path: string,
  handler: (url: URL, init?: RequestInit) => Response | Promise<Response> | unknown,
  username = 'hikaru',
) {
  if (username) localStorage.setItem('chessreplay.player', username);
  const fetcher = vi.fn(async (input: string, init?: RequestInit) => {
    const response = await handler(new URL(input, 'http://localhost'), init);
    return response instanceof Response ? response : Response.json(response);
  });
  vi.stubGlobal('fetch', fetcher);
  const view = render(
    <StrictMode>
      <MemoryRouter initialEntries={[path]}>
        <ChessReplay />
      </MemoryRouter>
    </StrictMode>,
  );
  return { ...view, fetcher, user: userEvent.setup() };
}

function deferred<T>() {
  let resolve: (value: T) => void = () => {
    throw new Error('Promise was not initialized');
  };
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function coordinates(board: HTMLElement, square: string) {
  const tile = board.querySelector(`[data-square="${square}"]`);
  if (!(tile instanceof HTMLElement)) throw new Error('Chess square was not rendered');
  return tile;
}

describe('Dashboard and games', () => {
  it('opens saved games for a normalized player without importing', async () => {
    const { user, fetcher } = start(
      '/',
      (url) => {
        if (url.pathname.endsWith('/analyses')) return [];
        expect(url.pathname).toBe('/api/games');
        expect(url.searchParams.get('username')).toBe('hikaru');
        return { games: [{ ...game, latestAnalysisStatus: null }], nextCursor: null };
      },
      '',
    );
    await user.type(screen.getByLabelText('Chess.com username'), '  HIKARU ');
    await user.click(screen.getByRole('button', { name: 'View saved games' }));
    expect(
      await screen.findByRole('link', { name: 'Open game: hikaru vs opponent' }),
    ).toBeVisible();
    expect(localStorage.getItem('chessreplay.player')).toBe('hikaru');
    expect(fetcher.mock.calls.every(([, options]) => options?.method === 'GET')).toBe(true);
  });

  it('normalizes username, submits once, displays real import totals and remembers the selection', async () => {
    const response = deferred<object>();
    const { user, fetcher } = start(
      '/',
      (url, init) => {
        if (url.pathname === '/api/games/import') {
          expect(init?.body).toBe('{"username":"hikaru","limit":20}');
          return response.promise;
        }
        if (url.pathname === '/api/learners') return trainingLearner;
        if (url.pathname === '/api/training/progress') return trainingStats;
        expect(url.searchParams.get('username')).toBe('hikaru');
        expect(url.pathname).toBe('/api/dashboard/summary');
        return { games: 1, puzzles: 1 };
      },
      '',
    );
    await user.type(screen.getByLabelText('Chess.com username'), '  HIKARU ');
    await user.click(screen.getByRole('button', { name: 'Import games' }));
    expect(screen.getByRole('button', { name: 'Importing…' })).toBeDisabled();
    response.resolve({
      username: 'hikaru',
      selectedCount: 2,
      importedCount: 1,
      existingCount: 1,
      gameIds: [gameId, otherGameId],
      scanStatus: 'complete',
    });
    expect(await screen.findByText('1 imported · 1 already stored')).toBeVisible();
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(4));
    expect(localStorage.getItem('chessreplay.player')).toBe('hikaru');
    expect(screen.getByRole('link', { name: /1 ready puzzles/ })).toBeVisible();
  });

  it('refreshes the selected player summary after import', async () => {
    let summaryRequests = 0;
    const { user } = start('/', (url) => {
      if (url.pathname === '/api/dashboard/summary') {
        summaryRequests++;
        return { games: summaryRequests, puzzles: 2 };
      }
      if (url.pathname === '/api/learners') return trainingLearner;
      if (url.pathname === '/api/training/progress') return trainingStats;
      if (url.pathname === '/api/games/import')
        return {
          username: 'hikaru',
          selectedCount: 1,
          importedCount: 1,
          existingCount: 0,
          gameIds: [gameId],
          scanStatus: 'complete',
        };
      throw new Error(`Unexpected request: ${url.pathname}`);
    });
    await screen.findByRole('link', { name: 'View games, 1 stored' });
    await user.click(screen.getByRole('button', { name: 'Import games' }));
    expect(await screen.findByRole('link', { name: 'View games, 2 stored' })).toBeVisible();
    expect(summaryRequests).toBe(2);
  });

  it('retries a failed summary without requesting paginated collections', async () => {
    let attempts = 0;
    const { user, fetcher } = start('/', (url) => {
      if (url.pathname === '/api/learners') return trainingLearner;
      if (url.pathname === '/api/training/progress') return trainingStats;
      expect(url.pathname).toBe('/api/dashboard/summary');
      attempts++;
      return attempts === 1
        ? Response.json({ code: 'database_error', message: 'Summary unavailable' }, { status: 503 })
        : { games: 4, puzzles: 2 };
    });
    expect(await screen.findByText('Summary unavailable')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Retry counts' }));
    expect(await screen.findByRole('link', { name: 'View games, 4 stored' })).toBeVisible();
    expect(fetcher.mock.calls.some(([url]) => url.includes('/api/games?'))).toBe(false);
    expect(fetcher.mock.calls.some(([url]) => url.includes('/api/puzzles?'))).toBe(false);
  });

  it('aborts an unfinished summary when leaving the dashboard', async () => {
    const pending = deferred<object>();
    let requestSignal: AbortSignal | undefined;
    const { user } = start('/', (url, init) => {
      if (url.pathname === '/api/dashboard/summary') {
        requestSignal = init?.signal ?? undefined;
        return pending.promise;
      }
      if (url.pathname === '/api/learners') return trainingLearner;
      if (url.pathname === '/api/training/progress') return trainingStats;
      if (url.pathname.endsWith('/analyses')) return [];
      return { games: [], nextCursor: null };
    });
    await waitFor(() => expect(requestSignal).toBeDefined());
    await user.click(
      within(screen.getByRole('navigation', { name: 'Main navigation' })).getByRole('link', {
        name: 'Games',
      }),
    );
    expect(requestSignal?.aborted).toBe(true);
    pending.resolve({ games: 99, puzzles: 99 });
    expect(await screen.findByRole('heading', { name: 'No stored games' })).toBeVisible();
  });

  it('shows username validation and a useful import API error', async () => {
    const { user, fetcher } = start(
      '/',
      () =>
        Response.json(
          {
            code: 'player_not_found',
            message: 'Chess.com player not found',
          },
          { status: 404 },
        ),
      '',
    );
    const input = screen.getByLabelText('Chess.com username');
    await user.type(input, 'bad/name');
    await user.click(screen.getByRole('button', { name: 'Import games' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a Chess.com username');
    expect(fetcher).not.toHaveBeenCalled();
    await user.clear(input);
    await user.type(input, 'unknown');
    await user.click(screen.getByRole('button', { name: 'Import games' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Chess.com player not found');
    expect(localStorage.getItem('chessreplay.player')).toBeNull();
  });

  it.each([
    { reviewCount: 1, title: 'Train as @opponent →', heading: 'No puzzles due or new' },
    {
      reviewCount: 2,
      title: 'Train as @opponent in free practice →',
      heading: 'No review exercises',
    },
  ])(
    'offers the correct training mode to the exercise owner (%j)',
    async ({ reviewCount, title, heading }) => {
      const blackAnalysis = { ...analysis, scope: 'BLACK' };
      const { user } = start(`/games/${gameId}`, (url, init) => {
        if (url.pathname === `/api/games/${gameId}`) return { ...game, pgn };
        if (url.pathname.endsWith('/analyses')) return [blackAnalysis];
        if (url.pathname === `/api/analyses/${analysisId}`)
          return { ...blackAnalysis, mistakes: [] };
        if (url.pathname.endsWith('/puzzle-generations')) return [{ ...generation, reviewCount }];
        if (url.pathname === '/api/learners') {
          expect(init?.body).toContain('"username":"opponent"');
          return { ...trainingLearner, username: 'opponent' };
        }
        if (url.pathname === '/api/training/queue') return { puzzles: [], nextCursor: null };
        if (url.pathname === '/api/puzzles') {
          expect(url.searchParams.get('username')).toBe('opponent');
          expect(url.searchParams.get('mode')).toBe('review');
          return { puzzles: [], nextCursor: null };
        }
        throw new Error(`Unexpected request: ${url.pathname}`);
      });
      await user.click(await screen.findByRole('button', { name: title }));
      expect(await screen.findByRole('heading', { name: heading })).toBeVisible();
      expect(localStorage.getItem('chessreplay.player')).toBe('opponent');
    },
  );

  it.each([
    { limit: 1, afterPly: 0, nextAfterPly: 6 },
    { limit: 1, afterPly: 0, nextAfterPly: null },
    { limit: 0, afterPly: 6, nextAfterPly: null },
  ])('offers full generation after a completed partial operation (%j)', async (range) => {
    const { user, fetcher } = start(`/games/${gameId}`, (url, init) => {
      if (url.pathname === `/api/games/${gameId}`) return { ...game, pgn };
      if (url.pathname.endsWith('/analyses')) return [analysis];
      if (url.pathname === `/api/analyses/${analysisId}`) return { ...analysis, mistakes: [] };
      if (url.pathname.endsWith('/puzzle-generations')) return [{ ...generation, ...range }];
      expect(url.pathname).toBe(`/api/analyses/${analysisId}/puzzles/generate`);
      expect(init?.body).toBe('{"all":true}');
      return generation;
    });
    await user.click(await screen.findByRole('button', { name: 'Generate exercises' }));
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: 'Generate exercises' })).toBeNull(),
    );
    expect(fetcher.mock.calls.filter(([url]) => url.endsWith('/puzzles/generate'))).toHaveLength(1);
  });

  it.each(['COMPLETED', 'RUNNING'])(
    'retains the historical full generation (%s)',
    async (status) => {
      start(`/games/${gameId}`, (url) => {
        const full = { ...generation, status };
        if (url.pathname === `/api/games/${gameId}`) return { ...game, pgn };
        if (url.pathname.endsWith('/analyses')) return [analysis];
        if (url.pathname.endsWith('/puzzle-generations'))
          return [
            ...Array.from({ length: 19 }, (_, i) => ({
              ...generation,
              id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
              limit: 1,
            })),
            full,
          ];
        if (url.pathname === `/api/analyses/${analysisId}`) return { ...analysis, mistakes: [] };
        return full;
      });
      expect(await screen.findByText(`Generation ${status.toLowerCase()}.`)).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Generate exercises' })).toBeNull();
    },
  );

  it.each([
    { reviewCount: 0, scheduled: true, practice: false },
    { reviewCount: 1, scheduled: true, practice: true },
    { reviewCount: 2, scheduled: false, practice: true },
  ])(
    'links each exercise type to its training mode (%j)',
    async ({ reviewCount, scheduled, practice }) => {
      const both = { ...analysis, scope: 'BOTH' };
      start(`/games/${gameId}`, (url) => {
        if (url.pathname === `/api/games/${gameId}`) return { ...game, pgn };
        if (url.pathname.endsWith('/analyses')) return [both];
        if (url.pathname === `/api/analyses/${analysisId}`) return { ...both, mistakes: [] };
        return [{ ...generation, reviewCount }];
      });
      await screen.findByText('Generation completed.');
      const scheduleLink = screen.queryByRole('link', { name: /Go to training/ });
      const reviewLink = screen.queryByRole('link', { name: /Review exercises in free practice/ });
      expect(scheduleLink?.getAttribute('href') ?? null).toBe(scheduled ? '/training' : null);
      expect(reviewLink?.getAttribute('href') ?? null).toBe(
        practice ? '/training?mode=practice&exercise=review' : null,
      );
    },
  );

  it('follows opaque game cursors, shows analysis status, and never fetches PGN on the list', async () => {
    const { user, fetcher } = start('/games', (url) => {
      expect(url.pathname).toBe('/api/games');
      expect(url.searchParams.get('username')).toBe('hikaru');
      return url.searchParams.get('cursor') === 'opaque-key'
        ? {
            games: [
              {
                ...game,
                id: otherGameId,
                whiteUsername: 'another',
                blackUsername: 'hikaru',
                latestAnalysisStatus: 'RETRYING',
              },
              { ...game, latestAnalysisStatus: null },
            ],
            nextCursor: null,
          }
        : { games: [{ ...game, latestAnalysisStatus: 'COMPLETED' }], nextCursor: 'opaque-key' };
    });
    expect(
      await screen.findByRole('link', { name: 'Open game: hikaru vs opponent' }),
    ).toBeVisible();
    expect(await screen.findByText('Analyzed')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByRole('link', { name: 'Open game: another vs hikaru' })).toBeVisible();
    expect(screen.getByText('Black')).toBeVisible();
    expect(screen.getByText('Retrying')).toBeVisible();
    expect(screen.getByText('Not analyzed')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(
      await screen.findByRole('link', { name: 'Open game: hikaru vs opponent' }),
    ).toBeVisible();
    expect(fetcher.mock.calls.map(([path]) => new URL(path, 'http://localhost').pathname)).toEqual([
      '/api/games',
      '/api/games',
      '/api/games',
    ]);
  });

  it(
    'replays a game and tracks accepted analysis, failure, retry and generation',
    { timeout: 12_000 },
    async () => {
      let status = 'QUEUED';
      let submitted = false;
      let generationStarted = false;
      let retries = 0;
      const { user } = start(`/games/${gameId}`, (url, init) => {
        if (url.pathname === `/api/games/${gameId}`) return { ...game, pgn };
        if (url.pathname.endsWith('/analyses'))
          return submitted
            ? [
                {
                  ...analysis,
                  status,
                  failureCode: status === 'FAILED' ? 'analyzer_timeout' : null,
                  retryable: status === 'FAILED',
                },
              ]
            : [];
        if (url.pathname.endsWith('/analyze')) {
          expect(init?.body).toBe('{"scope":"white"}');
          submitted = true;
          return Response.json(
            {
              id: analysisId,
              status,
              durationMs: null,
              mistakeCount: 0,
              reused: false,
              statusUrl: `/analyses/${analysisId}`,
            },
            { status: 202 },
          );
        }
        if (url.pathname.endsWith('/retry')) {
          retries++;
          status = 'RETRYING';
          return { id: analysisId, status: 'QUEUED', statusUrl: `/analyses/${analysisId}` };
        }
        if (url.pathname === `/api/analyses/${analysisId}`) {
          const response = {
            ...analysis,
            status,
            failureCode: status === 'FAILED' ? 'analyzer_timeout' : null,
            retryable: status === 'FAILED',
          };
          if (status === 'QUEUED') status = 'RUNNING';
          else if (status === 'RUNNING') status = 'FAILED';
          else if (status === 'RETRYING') status = 'COMPLETED';
          return response;
        }
        if (url.pathname.endsWith('/puzzle-generations'))
          return generationStarted ? [generation] : [];
        if (url.pathname.endsWith('/generate')) {
          expect(init?.body).toBe('{"all":true}');
          generationStarted = true;
          return { ...generation, status: 'RUNNING', processedCount: 1, createdCount: 1 };
        }
        expect(url.pathname).toBe(`/api/puzzle-generations/${generationId}`);
        return generation;
      });
      expect(screen.getByText('Loading game…')).toBeVisible();
      expect(await screen.findByRole('heading', { name: 'hikaru vs opponent' })).toBeVisible();
      await user.click(screen.getByRole('button', { name: 'Next move' }));
      expect(screen.getByText('Move 1 · e4')).toBeVisible();
      await user.click(screen.getByRole('button', { name: 'Flip board' }));
      expect(screen.getByRole('group', { name: 'Chessboard, black at bottom' })).toBeVisible();
      await user.click(screen.getByRole('button', { name: 'Start analysis' }));
      expect(await screen.findByText('Analysis queued.')).toBeVisible();
      expect(await screen.findByText('Analysis running.', {}, { timeout: 4_000 })).toBeVisible();
      await user.click(
        await screen.findByRole('button', { name: 'Retry analysis' }, { timeout: 4_000 }),
      );
      expect(await screen.findByText('Analysis retrying.')).toBeVisible();
      expect(retries).toBe(1);
      await user.click(
        await screen.findByRole('button', { name: /Move 4 · white/ }, { timeout: 4_000 }),
      );
      expect(screen.getByText('Move 3 · Nf6')).toBeVisible();
      await user.click(await screen.findByRole('button', { name: 'Generate exercises' }));
      expect(await screen.findByText('1 of 2 candidates processed')).toBeVisible();
      expect(
        await screen.findByText('2 of 2 candidates processed', {}, { timeout: 4_000 }),
      ).toBeVisible();
      expect(screen.getByText(/2 created · 0 existing · 1 for review/)).toBeVisible();
    },
  );
});

describe('Training', () => {
  it('loads FEN, checks a legal wrong move and then solves, blocks duplicates and never loads analysis or PGN', async () => {
    const answer = deferred<object>();
    const { user, fetcher } = start('/training?mode=practice', (url, init) => {
      if (url.pathname === '/api/puzzles')
        return {
          puzzles: [
            {
              ...puzzle,
              solution: 'do-not-display-solution',
              principalVariation: ['leak'],
              playedMove: 'leak',
            },
            blackPuzzle,
          ],
          nextCursor: null,
        };
      expect(url.pathname).toBe(`/api/puzzles/${puzzleId}/check`);
      return init?.body === '{"move":"h5h3"}'
        ? answer.promise
        : { correct: true, outcome: 'correct' };
    });
    const board = await screen.findByRole('group', { name: 'Chessboard, white at bottom' });
    expect(coordinates(board, 'h5').querySelector('[data-piece]')).not.toBeNull();
    expect(screen.queryByText(/do-not-display|leak/)).not.toBeInTheDocument();
    await user.click(coordinates(board, 'h5'));
    expect(coordinates(board, 'h3').querySelector('[style*="radial-gradient"]')).not.toBeNull();
    await user.click(coordinates(board, 'a5'));
    expect(await screen.findByRole('alert')).toHaveTextContent('That move is illegal');
    expect(fetcher).toHaveBeenCalledTimes(1);
    fireEvent.click(coordinates(board, 'h3'));
    fireEvent.click(coordinates(board, 'h3'));
    expect(screen.getByText('Checking your move…')).toBeVisible();
    expect(fetcher).toHaveBeenCalledTimes(2);
    answer.resolve({ correct: false, outcome: 'incorrect' });
    expect(await screen.findByRole('alert')).toHaveTextContent('does not solve');
    expect(coordinates(board, 'h5').querySelector('[data-piece]')).not.toBeNull();
    await user.click(coordinates(board, 'h5'));
    await user.click(coordinates(board, 'f7'));
    expect(await screen.findByText('Correct! You found a strong move.')).toBeVisible();
    expect(coordinates(board, 'f7').querySelector('[data-piece]')).not.toBeNull();
    await user.click(screen.getByRole('button', { name: /Next puzzle/ }));
    expect(await screen.findByRole('group', { name: 'Chessboard, black at bottom' })).toBeVisible();
    expect(screen.getByText('Black to move')).toBeVisible();
    expect(fetcher.mock.calls.every(([url]) => url.startsWith('/api/puzzles'))).toBe(true);
  });

  it('offers every promotion, sends the chosen underpromotion in UCI and displays the promoted piece', async () => {
    const { user, fetcher } = start('/training?mode=practice', (url, init) => {
      if (url.pathname === '/api/puzzles')
        return { puzzles: [{ ...puzzle, initialFen: promotionFen }], nextCursor: null };
      expect(init?.body).toBe('{"move":"a7a8n"}');
      return { correct: true, outcome: 'correct' };
    });
    const board = await screen.findByRole('group', { name: 'Chessboard, white at bottom' });
    await user.click(coordinates(board, 'a7'));
    await user.click(coordinates(board, 'a8'));
    const form = screen.getByRole('group', { name: 'Promote pawn to' });
    for (const piece of ['Queen', 'Rook', 'Bishop', 'Knight'])
      expect(within(form).getByRole('button', { name: piece })).toBeEnabled();
    expect(fetcher).toHaveBeenCalledTimes(1);
    await user.click(within(form).getByRole('button', { name: 'Knight' }));
    expect(await screen.findByText('Correct! You found a strong move.')).toBeVisible();
    expect(coordinates(board, 'a8').querySelector('[data-piece="wN"]')).not.toBeNull();
  });

  it('converts legal moves to lowercase long UCI and handles invalid coordinates and server rejections', async () => {
    const chess = readPosition(promotionFen);
    const move = chess
      ?.moves({ square: 'a7', verbose: true })
      .find((move) => move.promotion === 'n');
    expect(move && moveUci(move)).toBe('a7a8n');
    const { user, fetcher } = start('/training?mode=practice', (url) =>
      url.pathname === '/api/puzzles'
        ? { puzzles: [puzzle], nextCursor: null }
        : Response.json({ code: 'illegal_move', message: 'Illegal move' }, { status: 422 }),
    );
    await user.click(await screen.findByText('Enter a move by coordinates'));
    const input = screen.getByLabelText('UCI move');
    await user.type(input, 'Qxf7');
    await user.click(screen.getByRole('button', { name: 'Check move' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a UCI move');
    expect(fetcher).toHaveBeenCalledTimes(1);
    await user.clear(input);
    await user.type(input, 'h5f7');
    await user.click(screen.getByRole('button', { name: 'Check move' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The server rejected that move as illegal',
    );
  });
});

it('cancels the current request on navigation and ignores late responses, including under Strict Mode', async () => {
  const pending = deferred<object>();
  let requestSignal: AbortSignal | null | undefined;
  const { user, fetcher } = start('/training?mode=practice', (url, init) => {
    if (url.pathname === '/api/puzzles' && url.searchParams.get('limit') === '12') {
      requestSignal = init?.signal;
      return pending.promise;
    }
    return url.pathname === '/api/games'
      ? { games: [], nextCursor: null }
      : { puzzles: [], nextCursor: null };
  });
  await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
  await user.click(
    within(screen.getByRole('navigation', { name: 'Main navigation' })).getByRole('link', {
      name: 'Games',
    }),
  );
  expect(requestSignal?.aborted).toBe(true);
  pending.resolve({ puzzles: [puzzle], nextCursor: null });
  expect(await screen.findByRole('heading', { name: 'No stored games' })).toBeVisible();
  expect(screen.queryByText('White to move')).not.toBeInTheDocument();
});

it('surfaces invalid API payloads without rendering corrupt puzzle state', async () => {
  start('/training?mode=practice', () => ({
    puzzles: [{ ...puzzle, initialFen: null }],
    nextCursor: null,
  }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'ChessReplay returned an unexpected response.',
  );
});

it('uses the puzzle cursor to load the next page and then ends the session', async () => {
  const { user, fetcher } = start('/training?mode=practice', (url) => {
    expect(url.searchParams.get('username')).toBe('hikaru');
    return url.searchParams.get('cursor') === blackPuzzle.id
      ? { puzzles: [blackPuzzle], nextCursor: null }
      : { puzzles: [puzzle], nextCursor: blackPuzzle.id };
  });
  expect(await screen.findByText('White to move')).toBeVisible();
  await user.click(screen.getByRole('button', { name: /Skip puzzle/ }));
  expect(await screen.findByText('Black to move')).toBeVisible();
  await user.click(screen.getByRole('button', { name: /Skip puzzle/ }));
  expect(await screen.findByRole('heading', { name: 'End of the puzzle queue' })).toBeVisible();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('opens a review without grading and plays a saved continuation on the board', async () => {
  const { user, fetcher } = start('/training?mode=practice', (url) => {
    if (url.pathname === '/api/puzzles')
      return { puzzles: [{ ...puzzle, mode: 'review' }], nextCursor: null };
    expect(url.pathname).toBe(`/api/puzzles/${puzzleId}/review`);
    return {
      playedMove: 'h5h3',
      lines: [
        {
          move: 'h5f7',
          evaluation: { kind: 'mate', value: 1, winning: true },
          variation: ['h5f7'],
        },
        { move: 'h5h3', evaluation: { kind: 'cp', value: 70, winning: null }, variation: ['h5h3'] },
      ],
    };
  });
  await user.click(await screen.findByRole('button', { name: /Played · h5h3/ }));
  await user.click(screen.getByRole('button', { name: 'Next move' }));
  const board = screen.getByRole('group', { name: 'Chessboard, white at bottom' });
  expect(coordinates(board, 'h3').querySelector('[data-piece="wQ"]')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Check move' })).not.toBeInTheDocument();
  expect(screen.getByText(/Scores are omitted/)).toBeVisible();
  expect(screen.queryByText(/70 cp|Mate in 1/)).not.toBeInTheDocument();
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it('retries the same failed submission, updates the cycle, and displays the saved schedule', async () => {
  const submitted: unknown[] = [];
  let checked = 0;
  const freshCycle = 'a7e52cc7-e56b-4ce8-acab-bda201be2723';
  const network = deferred<Response>();
  const { user, fetcher } = start('/training', (url, init) => {
    if (url.pathname === '/api/learners') return trainingLearner;
    expect(url.searchParams.get('learnerId') ?? trainingLearner.id).toBe(trainingLearner.id);
    if (url.pathname === '/api/training/progress')
      return {
        ...trainingStats,
        duePuzzles: checked,
        newPuzzles: checked ? 0 : 1,
      };
    if (url.pathname === '/api/training/queue')
      return {
        puzzles: [newTrainingPuzzle, dueTrainingPuzzle],
        nextCursor: null,
      };
    if (url.pathname === '/api/training/attempts') {
      expect(typeof init?.body).toBe('string');
      if (typeof init?.body !== 'string') throw new Error('Expected attempt');
      const body: unknown = JSON.parse(init.body);
      submitted.push(body);
      if (submitted.length === 1) return network.promise;
      const correct = submitted.length === 3;
      checked = correct ? 0 : 1;
      return {
        id: trainingCycle,
        correct,
        outcome: correct ? 'CORRECT' : 'INCORRECT',
        attemptedAt: date,
        hintLevel: 0,
        stage: correct ? 1 : 0,
        cycleId: correct ? freshCycle : trainingCycle,
        nextReviewAt: correct ? '2026-12-06T13:00:00.000Z' : date,
        status: correct ? 'scheduled' : 'due',
      };
    }
    throw new Error(`Unexpected endpoint ${url.pathname}`);
  });
  const board = await screen.findByRole('group', { name: 'Chessboard, white at bottom' });
  expect(screen.getByText('New', { exact: true })).toBeVisible();
  await user.click(coordinates(board, 'h5'));
  fireEvent.click(coordinates(board, 'h3'));
  fireEvent.click(coordinates(board, 'h3'));
  expect(submitted).toHaveLength(1);
  network.resolve(
    Response.json({ code: 'database_error', message: 'Unavailable' }, { status: 503 }),
  );
  const retry = await screen.findByRole('button', { name: 'Retry same move' });
  await user.click(retry);
  expect(await screen.findByText(/does not solve/)).toBeVisible();
  expect(submitted[1]).toEqual(submitted[0]);
  expect(coordinates(board, 'h5').querySelector('[data-piece="wQ"]')).toBeVisible();
  expect(await screen.findByText('1 due now · 0 new')).toBeVisible();

  await user.click(coordinates(board, 'h5'));
  await user.click(coordinates(board, 'f7'));
  expect(await screen.findByText(/Next review:/)).toBeVisible();
  expect(submitted[2]).toEqual(expect.objectContaining({ cycleId: trainingCycle, move: 'h5f7' }));
  expect(submitted[0]).toEqual(expect.objectContaining({ cycleId: null, move: 'h5h3' }));
  expect(coordinates(board, 'f7').querySelector('[data-piece="wQ"]')).toBeVisible();
  await user.click(screen.getByRole('button', { name: /Next puzzle/ }));
  expect(await screen.findByText('Due for review')).toBeVisible();
  await user.click(screen.getByRole('button', { name: /Skip puzzle/ }));
  expect(await screen.findByRole('heading', { name: 'End of the training queue' })).toBeVisible();
  expect(submitted).toHaveLength(3);
  await user.click(screen.getByRole('button', { name: 'Refresh queue' }));
  expect(await screen.findByText('New', { exact: true })).toBeVisible();
  expect(fetcher.mock.calls.every(([url]) => !url.includes('/analyses'))).toBe(true);
});

it('opens a game from attempt history at the position before the original mistake', async () => {
  const { user } = start('/training/history', (url) => {
    switch (url.pathname) {
      case '/api/learners':
        return trainingLearner;
      case '/api/training/history':
        return {
          attempts: [
            {
              id: trainingCycle,
              puzzleId,
              gameId,
              ply: 7,
              moveNumber: 4,
              color: 'WHITE',
              move: 'h5f7',
              outcome: 'CORRECT',
              attemptedAt: date,
              hintLevel: 0,
              stageAfter: 1,
              nextReviewAfter: date,
            },
          ],
          nextCursor: null,
        };
      case `/api/games/${gameId}`:
        return { ...game, pgn };
      case `/api/games/${gameId}/analyses`:
        return [];
      default:
        throw new Error(`Unexpected endpoint ${url.pathname}`);
    }
  });
  const attempt = await screen.findByRole('link', { name: 'Move 4 · white' });
  expect(attempt).toHaveAttribute('href', `/games/${gameId}?beforePly=7`);
  await user.click(attempt);

  const board = await screen.findByRole('group', { name: 'Chessboard, white at bottom' });
  expect(coordinates(board, 'h5').querySelector('[data-piece="wQ"]')).toBeVisible();
  expect(screen.getByText('Move 3 · Nf6')).toBeVisible();
  await user.click(screen.getByRole('button', { name: 'Next move' }));
  expect(screen.getByText('Move 4 · Qh3')).toBeVisible();
});

it('marks the active training mode and clears a draft move without checking it', async () => {
  const { user, fetcher } = start('/training', (url) => {
    switch (url.pathname) {
      case '/api/learners':
        return trainingLearner;
      case '/api/training/progress':
        return trainingStats;
      case '/api/training/queue':
        return { puzzles: [newTrainingPuzzle], nextCursor: null };
      case '/api/puzzles':
        return { puzzles: [puzzle], nextCursor: null };
      default:
        throw new Error(`Unexpected endpoint ${url.pathname}`);
    }
  });
  const modes = screen.getByRole('navigation', { name: 'Training modes' });
  const scheduled = within(modes).getByRole('link', { name: 'Scheduled training' });
  const practice = within(modes).getByRole('link', { name: 'Free practice' });
  expect(scheduled).toHaveAttribute('aria-current', 'page');
  expect(await screen.findByText('New', { exact: true })).toBeVisible();
  await user.click(practice);
  expect(practice).toHaveAttribute('aria-current', 'page');
  expect(scheduled).not.toHaveAttribute('aria-current');
  expect(await screen.findByRole('heading', { name: 'This session' })).toBeVisible();

  const clear = screen.getByRole('button', { name: 'Clear move' });
  expect(clear).toBeDisabled();
  await user.click(screen.getByText('Enter a move by coordinates'));
  const input = screen.getByLabelText('UCI move');
  await user.type(input, 'h5');
  expect(clear).toBeEnabled();
  await user.click(clear);
  expect(input).toHaveValue('');
  expect(clear).toBeDisabled();
  expect(fetcher.mock.calls.every(([url]) => !/\/(check|attempts)$/.test(url))).toBe(true);

  await user.click(scheduled);
  expect(scheduled).toHaveAttribute('aria-current', 'page');
  expect(await screen.findByText('New', { exact: true })).toBeVisible();
});

it('recovers the same learner on reload, and changing the username selects a different learner', async () => {
  const browserIds: string[] = [];
  const calls: string[] = [];
  const secondId = '5102040b-ec3b-41fd-8882-dd804c252af3';
  function handler(url: URL, init?: RequestInit) {
    if (url.pathname === '/api/learners') {
      if (typeof init?.body !== 'string') throw new Error('Expected learner request');
      const body: unknown = JSON.parse(init.body);
      if (
        typeof body !== 'object' ||
        body === null ||
        !('browserId' in body) ||
        typeof body.browserId !== 'string' ||
        !('username' in body) ||
        typeof body.username !== 'string'
      ) {
        throw new Error('Invalid learner request');
      }
      browserIds.push(body.browserId);
      return {
        id: body.username === 'hikaru' ? trainingLearner.id : secondId,
        username: body.username,
      };
    }
    const id = url.searchParams.get('learnerId');
    if (url.pathname === '/api/training/queue') {
      if (id) calls.push(id);
      return { puzzles: [], nextCursor: null };
    }
    return { ...trainingStats, duePuzzles: id === trainingLearner.id ? 2 : 0, newPuzzles: 0 };
  }
  const first = start('/training', handler);
  expect(await screen.findByText('2 due now · 0 new')).toBeVisible();
  expect(await screen.findByRole('heading', { name: 'No puzzles due or new' })).toBeVisible();
  first.unmount();
  const second = start('/training', handler);
  expect(await screen.findByText('2 due now · 0 new')).toBeVisible();
  second.unmount();
  start('/training', handler, 'someone_else');
  expect(await screen.findByText('0 due now · 0 new')).toBeVisible();
  expect(new Set(browserIds).size).toBe(1);
  expect(calls).toEqual([trainingLearner.id, trainingLearner.id, secondId]);
});

it(
  'resumes a pending operation on reload and cancels polling without marking it failed',
  { timeout: 12_000 },
  async () => {
    const slow = deferred<object>();
    let polls = 0;
    let pollingSignal: AbortSignal | undefined;
    const handler = (url: URL, init?: RequestInit) => {
      if (url.pathname === `/api/games/${gameId}`) return { ...game, pgn };
      if (url.pathname.endsWith('/analyses')) return [{ ...analysis, status: 'RUNNING' }];
      if (url.pathname.endsWith(analysisId)) {
        polls++;
        pollingSignal = init?.signal ?? undefined;
        if (polls === 1)
          return Response.json(
            { code: 'unavailable', message: 'Temporary outage' },
            { status: 503 },
          );
        return slow.promise;
      }
      throw new Error(`Unexpected endpoint ${url.pathname}`);
    };
    const page = start(`/games/${gameId}`, handler);
    expect(await screen.findByText('Analysis running.')).toBeVisible();
    expect(
      await screen.findByText(/Temporary outage.*Retrying/, {}, { timeout: 4_000 }),
    ).toBeVisible();
    await waitFor(() => expect(polls).toBe(2), { timeout: 4_000 });
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    expect(polls).toBe(2);
    page.unmount();
    expect(pollingSignal?.aborted).toBe(true);
    slow.resolve(analysis);
    start(`/games/${gameId}`, handler);
    expect(await screen.findByText('Analysis running.')).toBeVisible();
  },
);

it('restores hint status on reload and reveals a Black promotion arrow only on request', async () => {
  let highest = 0;
  let fail = true;
  const attempted: string[] = [];
  function handler(url: URL, init?: RequestInit) {
    if (url.pathname === '/api/learners') return trainingLearner;
    if (url.pathname === '/api/training/progress') return trainingStats;
    if (url.pathname === '/api/training/queue')
      return {
        puzzles: [
          { ...dueTrainingPuzzle, hintLevel: highest, initialFen: '7k/8/8/8/8/8/p7/7K b - - 0 1' },
        ],
        nextCursor: null,
      };
    if (url.pathname.endsWith('/hints')) {
      const body: unknown = JSON.parse(String(init?.body));
      expect(body).toHaveProperty('cycleId', trainingCycle);
      if (typeof body !== 'object' || body === null || !('level' in body))
        throw new Error('Expected hint request');
      if (body.level === 1) {
        highest = 1;
        return { level: 1, from: 'a2', hintLevel: 1 };
      }
      if (fail) {
        fail = false;
        return Response.json(
          { code: 'database_error', message: 'Temporary outage' },
          { status: 503 },
        );
      }
      highest = 2;
      return { level: 2, from: 'a2', to: 'a1', move: 'a2a1n', promotion: 'n', hintLevel: 2 };
    }
    if (url.pathname.endsWith('/attempts')) {
      attempted.push(String(init?.body));
      return {
        id: trainingCycle,
        correct: true,
        outcome: 'CORRECT',
        attemptedAt: date,
        hintLevel: 2,
        stage: 0,
        cycleId: trainingCycle,
        nextReviewAt: date,
        status: 'scheduled',
      };
    }
    throw new Error(`Unexpected endpoint ${url.pathname}`);
  }
  const first = start('/training', handler);
  const initialBoard = await screen.findByRole('group', { name: 'Chessboard, black at bottom' });
  expect(first.fetcher.mock.calls.every(([url]) => !url.endsWith('/hints'))).toBe(true);
  const pieceHint = screen.getByRole('button', { name: 'Hint' });
  await first.user.click(pieceHint);
  expect(await screen.findByText('Look at the piece on a2.')).toBeVisible();
  expect(initialBoard).toHaveAttribute('data-highlighted-square', 'a2');
  expect(initialBoard.querySelector('marker')).toBeNull();
  expect(pieceHint).toBeDisabled();
  first.unmount();

  const second = start('/training', handler);
  const board = await screen.findByRole('group', { name: 'Chessboard, black at bottom' });
  expect(screen.getByText('Assistance recorded · Level 1')).toBeVisible();
  expect(board).not.toHaveAttribute('data-highlighted-square');
  expect(screen.getByRole('button', { name: 'Hint' })).toBeEnabled();
  expect(second.fetcher.mock.calls.every(([url]) => !url.endsWith('/hints'))).toBe(true);
  const reveal = screen.getByRole('button', { name: 'Show best move' });
  await second.user.click(reveal);
  expect(await screen.findByText('Temporary outage')).toBeVisible();
  expect(board.querySelector('marker')).toBeNull();
  expect(reveal).toBeEnabled();
  await second.user.click(reveal);
  expect(await screen.findByText('Promote to Knight.')).toBeVisible();
  expect(board.querySelector('marker[id$="-a2-a1"]')).toBeInTheDocument();
  expect(reveal).toBeDisabled();
  await second.user.click(screen.getByRole('button', { name: 'Play revealed move' }));
  expect(await screen.findByText(/Correct! Assisted solution/)).toBeVisible();
  expect(attempted).toHaveLength(1);
  expect(JSON.parse(attempted[0])).toHaveProperty('move', 'a2a1n');
  expect(coordinates(board, 'a1').querySelector('[data-piece="bN"]')).toBeVisible();
  expect(board.querySelector('marker')).toBeNull();
});

it('requests the explanation for a solved attempt without revealing assistance beforehand', async () => {
  const { user, fetcher } = start('/training', (url, init) => {
    if (url.pathname === '/api/learners') return trainingLearner;
    if (url.pathname === '/api/training/progress') return trainingStats;
    if (url.pathname === '/api/training/queue')
      return { puzzles: [newTrainingPuzzle], nextCursor: null };
    if (url.pathname.endsWith('/attempts'))
      return {
        id: trainingCycle,
        correct: true,
        outcome: 'CORRECT',
        attemptedAt: date,
        hintLevel: 0,
        stage: 1,
        cycleId: trainingCycle,
        nextReviewAt: date,
        status: 'scheduled',
      };
    if (url.pathname.endsWith('/hints')) {
      expect(JSON.parse(String(init?.body))).toEqual({
        level: 3,
        learnerId: trainingLearner.id,
        attemptId: trainingCycle,
      });
      return { level: 3, explanation: mateExplanation, hintLevel: 0 };
    }
    throw new Error(`Unexpected endpoint ${url.pathname}`);
  });
  const board = await screen.findByRole('group', { name: 'Chessboard, white at bottom' });
  const explanation = screen.getByRole('button', { name: 'Explain why' });
  expect(explanation).toBeDisabled();
  await user.click(coordinates(board, 'h5'));
  await user.click(coordinates(board, 'f7'));
  expect(await screen.findByText(/Correct! You found a strong move/)).toBeVisible();
  expect(fetcher.mock.calls.every(([url]) => !url.endsWith('/hints'))).toBe(true);
  await user.click(explanation);
  expect(await screen.findByRole('heading', { name: 'Why this move?' })).toBeVisible();
  expect(explanation).toBeDisabled();
  expect(screen.getByText('Qxf7# captures a pawn and delivers checkmate.')).toBeVisible();
  expect(screen.queryByText(/Assistance recorded/)).not.toBeInTheDocument();
});

it('shows played and recommended moves and their observations without a summary or pawn delta', () => {
  render(
    <ExplanationPanel
      explanation={{
        ...mateExplanation,
        summary: 'Stockfish prefers the accepted alternative Nd2 to c4.',
        played: { san: 'c4', uci: 'c2c4', evaluation: { kind: 'cp', value: -170, winning: null } },
        solution: { san: 'Nd2', uci: 'b1d2', evaluation: { kind: 'cp', value: 30, winning: null } },
        evaluation: 'From White’s perspective: -1.70 after c4; +0.30 after Nd2.',
        improvementCp: 200,
        observations: ['In the saved line after c4, dxc4 captures your pawn.'],
        continuation: [{ san: 'Nd2', uci: 'b1d2' }],
      }}
      fen={puzzle.initialFen}
      orientation="white"
    />,
  );
  const panel = screen.getByRole('region', { name: 'Move explanation' });
  expect(panel).toHaveTextContent('Played c4 · Recommended Nd2');
  expect(panel).toHaveTextContent('In the saved line after c4, dxc4 captures your pawn.');
  expect(panel).not.toHaveTextContent(/Stockfish prefers|Engine score change|pawns\./);
});
