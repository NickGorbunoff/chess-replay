import { DEFAULT_POSITION } from 'chess.js';
import { useState } from 'react';
import type { FormEvent } from 'react';
import { Link, useNavigate } from 'react-router';
import { api, describeError } from '../../api/client';
import type { imported } from '../../api/contracts';
import { useAction, useLoad } from '../../api/hooks';
import { normalizeUsername, usePlayer } from '../../app/player';
import { Notice } from '../../app/ui';
import { Board } from '../../chess/board';
import { TrainingProgressCard } from '../training/progress';

type ImportResult = ReturnType<typeof imported.parse>;

async function countAll<T>(
  page: (cursor?: string) => Promise<{ items: T[]; nextCursor: string | null }>,
) {
  let total = 0;
  let cursor: string | undefined;
  const seen = new Set<string>();
  do {
    const data = await page(cursor);
    total += data.items.length;
    cursor = data.nextCursor ?? undefined;
    if (cursor && seen.has(cursor)) throw new Error('Pagination cursor repeated');
    if (cursor) seen.add(cursor);
  } while (cursor);
  return total;
}

function Counts({ username, revision }: { username: string; revision: number }) {
  const { result, reload } = useLoad(`${username}:${revision}`, (signal) =>
    Promise.all([
      countAll(async (cursor) => {
        const page = await api.games(username, 100, signal, cursor);
        return { items: page.games, nextCursor: page.nextCursor };
      }),
      countAll(async (cursor) => {
        const page = await api.puzzles(username, 100, signal, cursor);
        return { items: page.puzzles, nextCursor: page.nextCursor };
      }),
    ]),
  );
  const [games, puzzles] = result.status === 'ready' ? result.data : [];
  return (
    <>
      <div className="stat-grid" aria-live="polite">
        <Link
          to="/games"
          className="card stat"
          aria-label={games === undefined ? 'View games' : `View games, ${games} stored`}
        >
          <span className="tile-symbol" aria-hidden="true">
            ▤
          </span>
          <span className="stat-number">{games ?? '—'}</span>
          <span className="stat-name">Stored games</span>
          <span className="stat-link">
            View games <span aria-hidden="true">→</span>
          </span>
        </Link>
        <Link
          to="/training"
          className="card stat"
          aria-label={
            puzzles === undefined ? 'Start training' : `Start training, ${puzzles} ready puzzles`
          }
        >
          <span className="tile-symbol" aria-hidden="true">
            ♘
          </span>
          <span className="stat-number">{puzzles ?? '—'}</span>
          <span className="stat-name">Ready puzzles</span>
          <span className="stat-link">
            Start training <span aria-hidden="true">→</span>
          </span>
        </Link>
      </div>
      {result.status === 'loading' && (
        <p className="muted" role="status">
          Counting stored games and puzzles…
        </p>
      )}
      {result.status === 'error' && (
        <Notice tone="error">
          {result.message}{' '}
          <button type="button" className="text-button" onClick={reload}>
            Retry counts
          </button>
        </Notice>
      )}
    </>
  );
}

export function Dashboard() {
  const { username, remembered, select } = usePlayer();
  const navigate = useNavigate();
  const [input, setInput] = useState(username);
  const [openingGames, setOpeningGames] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<ImportResult>();
  const [revision, setRevision] = useState(0);
  const action = useAction();
  const showLibrary = username && !openingGames;

  function readPlayer() {
    const player = normalizeUsername(input);
    setResult(undefined);
    if (!player) {
      setError('Enter a Chess.com username using letters, numbers, underscores, or hyphens.');
      return '';
    }
    setError('');
    return player;
  }

  function viewGames(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (action.busy) return;
    const player = readPlayer();
    if (!player) return;
    setOpeningGames(true);
    select(player);
    navigate('/games');
  }

  function importGames() {
    if (action.busy) return;
    const player = readPlayer();
    if (!player) return;
    action.run(
      (signal) => api.importGames(player, signal),
      (imported) => {
        select(imported.username);
        setInput(imported.username);
        setResult(imported);
        setRevision((value) => value + 1);
      },
      (failure) => setError(describeError(failure)),
    );
  }

  return (
    <>
      <header className="page-heading">
        <h1>Dashboard</h1>
      </header>
      <section className="hero">
        <div className="hero-copy">
          <h2>
            Learn from your <br />
            own games.
          </h2>
          <p>Turn mistakes from your own chess games into positions worth playing again.</p>
        </div>
        <div className="hero-board">
          <Board fen={DEFAULT_POSITION} orientation="white" decorative />
        </div>
      </section>
      <div className="dashboard-grid">
        <section className="card import-card">
          <h2>Chess.com player</h2>
          <p className="muted">
            View saved games or import up to 20 recent rapid, blitz, or bullet games.
          </p>
          <form onSubmit={viewGames} noValidate>
            <label htmlFor="username">Chess.com username</label>
            <div className="input-row">
              <div className="input-prefix">
                <span aria-hidden="true">@</span>
                <input
                  id="username"
                  value={input}
                  onChange={(event) => setInput(event.target.value)}
                  placeholder="e.g. Hikaru"
                  autoCapitalize="none"
                  spellCheck={false}
                  autoComplete="off"
                  disabled={action.busy}
                  required
                />
              </div>
              <button type="submit" className="button primary" disabled={action.busy}>
                View saved games
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={action.busy}
                onClick={importGames}
              >
                {action.busy ? 'Importing…' : 'Import games'}
              </button>
            </div>
          </form>
          {error && <Notice tone="error">{error}</Notice>}
          {username && !remembered && (
            <Notice>
              The browser could not save this profile. It is selected until you reload.
            </Notice>
          )}
          {result && (
            <Notice tone="success">
              <strong>
                {result.importedCount} imported · {result.existingCount} already stored
              </strong>
              {result.selectedCount === 0 && result.scanStatus === 'complete' && (
                <p>No eligible games were found.</p>
              )}
              {result.scanStatus !== 'complete' && (
                <p>
                  The Chess.com scan stopped early. These counts reflect the games it could read.
                </p>
              )}
            </Notice>
          )}
        </section>
        <section aria-label="Player library" className="library">
          <h2>Player library</h2>
          {showLibrary ? (
            <Counts username={username} revision={revision} />
          ) : (
            <div className="card library-empty">
              <span className="tile-symbol" aria-hidden="true">
                ♘
              </span>
              <p className="muted">Select a player to see their game and puzzle counts.</p>
            </div>
          )}
        </section>
      </div>
      {showLibrary && <TrainingProgressCard key={username} username={username} />}
    </>
  );
}
