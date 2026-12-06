import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it, vi } from 'vitest';
import { ChessReplay } from '../app/app';
import { moveUci, readPosition } from '../chess/position';
import {
  analysis,
  analysisId,
  blackPuzzle,
  game,
  gameId,
  otherGameId,
  pgn,
  promotionFen,
  puzzle,
  puzzleId,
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
  it('normalizes username, submits once, displays real import totals and remembers the selection', async () => {
    const response = deferred<object>();
    const { user, fetcher } = start(
      '/',
      (url, init) => {
        if (url.pathname === '/api/games/import') {
          expect(init?.body).toBe('{"username":"hikaru","limit":20}');
          return response.promise;
        }
        expect(url.searchParams.get('username')).toBe('hikaru');
        return url.pathname === '/api/games'
          ? { games: [game], nextCursor: null }
          : { puzzles: [puzzle], nextCursor: null };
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
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect(localStorage.getItem('chessreplay.player')).toBe('hikaru');
    expect(screen.getByRole('link', { name: /1 ready puzzles/ })).toBeVisible();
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

  it('follows opaque game cursors, shows analysis status, and never fetches PGN on the list', async () => {
    const { user, fetcher } = start('/games', (url) => {
      if (url.pathname.endsWith('/analyses')) return [analysis];
      expect(url.pathname).toBe('/api/games');
      expect(url.searchParams.get('username')).toBe('hikaru');
      return url.searchParams.get('cursor') === 'opaque-key'
        ? {
            games: [
              { ...game, id: otherGameId, whiteUsername: 'another', blackUsername: 'hikaru' },
            ],
            nextCursor: null,
          }
        : { games: [game], nextCursor: 'opaque-key' };
    });
    expect(
      await screen.findByRole('link', { name: 'Open game: hikaru vs opponent' }),
    ).toBeVisible();
    expect(await screen.findByText('Analyzed')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Next page' }));
    expect(await screen.findByRole('link', { name: 'Open game: another vs hikaru' })).toBeVisible();
    expect(screen.getByText('Black')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Previous page' }));
    expect(
      await screen.findByRole('link', { name: 'Open game: hikaru vs opponent' }),
    ).toBeVisible();
    expect(fetcher.mock.calls.every(([path]) => !path.endsWith(gameId))).toBe(true);
  });

  it('loads game details, replays PGN, handles a failed analysis and generates puzzles after retry', async () => {
    let complete = false;
    const run = deferred<Response>();
    const { user } = start(`/games/${gameId}`, (url, init) => {
      if (url.pathname === `/api/games/${gameId}`) return { ...game, pgn };
      if (url.pathname.endsWith('/analyses')) return complete ? [analysis] : [];
      if (url.pathname.endsWith('/analyze')) {
        expect(init?.body).toBe('{"scope":"white"}');
        if (complete)
          return {
            id: analysisId,
            status: 'COMPLETED',
            durationMs: 2000,
            mistakeCount: 1,
            reused: false,
          };
        return run.promise;
      }
      if (url.pathname.endsWith('/generate')) {
        const second = init?.body === '{"afterPly":7,"limit":10}';
        return {
          createdCount: 1,
          existingCount: 0,
          rejectedCount: 0,
          reviewCount: second ? 1 : 0,
          puzzleIds: [second ? blackPuzzle.id : puzzleId],
          rejections: [],
          nextAfterPly: second ? null : 7,
        };
      }
      return analysis;
    });
    expect(screen.getByText('Loading game…')).toBeVisible();
    expect(await screen.findByRole('heading', { name: 'hikaru vs opponent' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Next move' }));
    expect(screen.getByText('Move 1 · e4')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Flip board' }));
    expect(screen.getByRole('group', { name: 'Chessboard, black at bottom' })).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Start analysis' }));
    expect(screen.getByRole('button', { name: 'Analyzing…' })).toBeDisabled();
    run.resolve(
      Response.json(
        { code: 'analyzer_timeout', message: 'Analysis exceeded its time limit' },
        { status: 504 },
      ),
    );
    expect(await screen.findByRole('alert')).toHaveTextContent('Checking analysis history');
    complete = true;
    await user.click(screen.getByRole('button', { name: 'Start analysis' }));
    expect(await screen.findByText('Analysis complete. 1 mistake candidates.')).toBeVisible();
    await user.click(await screen.findByRole('button', { name: /Move 4 · white/ }));
    expect(screen.getByText('Move 3 · Nf6')).toBeVisible();
    await user.click(screen.getByRole('button', { name: 'Generate exercises' }));
    expect(await screen.findByText('2 created · 0 existing · 1 for review')).toBeVisible();
  });
});

describe('Training', () => {
  it('loads FEN, checks a legal wrong move and then solves, blocks duplicates and never loads analysis or PGN', async () => {
    const answer = deferred<object>();
    const { user, fetcher } = start('/training', (url, init) => {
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
    const { user, fetcher } = start('/training', (url, init) => {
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
    const { user, fetcher } = start('/training', (url) =>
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
  const { user, fetcher } = start('/training', (url, init) => {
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
  start('/training', () => ({ puzzles: [{ ...puzzle, initialFen: null }], nextCursor: null }));
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'ChessReplay returned an unexpected response.',
  );
});

it('uses the puzzle cursor to load the next page and then ends the session', async () => {
  const { user, fetcher } = start('/training', (url) => {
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
  const { user, fetcher } = start('/training', (url) => {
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
  expect(fetcher).toHaveBeenCalledTimes(2);
});
