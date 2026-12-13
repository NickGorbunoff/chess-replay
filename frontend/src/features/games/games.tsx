import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '../../api/client';
import type { OperationStatus } from '../../api/contracts';
import { useLoad } from '../../api/hooks';
import { displayDate, Empty, Loading, Notice, SelectPlayer } from '../../app/ui';

export function Games({ username }: { username: string }) {
  return (
    <>
      <header className="page-heading">
        <h1>Games</h1>
        <p className="muted">Open a game to replay its moves and find training positions.</p>
      </header>
      {username ? <GamesList username={username} /> : <SelectPlayer />}
    </>
  );
}

function GamesList({ username }: { username: string }) {
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors.at(-1);
  const page = useLoad(`${username}:${cursor ?? ''}`, (signal) =>
    api.games(username, 12, signal, cursor),
  );
  if (page.result.status === 'loading') return <Loading>Loading games…</Loading>;
  if (page.result.status === 'error')
    return (
      <Notice tone="error">
        {page.result.message}{' '}
        <button className="text-button" onClick={page.reload}>
          Retry
        </button>
      </Notice>
    );
  const { games, nextCursor } = page.result.data;

  return (
    <>
      <div className="section-heading">
        <h2>Game library</h2>
        <span className="pill">@{username}</span>
      </div>
      {!games.length && (
        <Empty title="No stored games">
          <p>Import recent games for this profile from the dashboard.</p>
          <Link className="button primary" to="/">
            Import games
          </Link>
        </Empty>
      )}
      {games.length > 0 && (
        <div className="card game-list">
          <div className="game-list-heading" aria-hidden="true">
            <span>Players</span>
            <span>Date</span>
            <span>Side</span>
            <span>Analysis</span>
            <span>Source</span>
          </div>
          <ul>
            {games.map((game) => (
              <li key={game.id} className="game-row">
                <div className="game-players">
                  <Link
                    to={`/games/${game.id}`}
                    aria-label={`Open game: ${game.whiteUsername} vs ${game.blackUsername}`}
                  >
                    <strong>{game.whiteUsername}</strong>
                    <span> vs </span>
                    <strong>{game.blackUsername}</strong>
                  </Link>
                </div>
                <time dateTime={game.endedAt}>{displayDate(game.endedAt)}</time>
                <span className="game-side">
                  {game.whiteUsername === username ? 'White' : 'Black'}
                </span>
                <GameStatus status={game.latestAnalysisStatus} />
                <a
                  href={game.sourceUrl}
                  target="_blank"
                  rel="noreferrer"
                  aria-label={`Source game: ${game.whiteUsername} vs ${game.blackUsername}`}
                >
                  Chess.com <span aria-hidden="true">↗</span>
                </a>
              </li>
            ))}
          </ul>
        </div>
      )}
      {(cursors.length > 1 || nextCursor) && (
        <nav aria-label="Game pagination" className="pagination">
          <button
            className="button secondary"
            disabled={cursors.length === 1}
            onClick={() => setCursors((values) => values.slice(0, -1))}
          >
            Previous page
          </button>
          <span>Page {cursors.length}</span>
          <button
            className="button secondary"
            disabled={!nextCursor}
            onClick={() => {
              if (nextCursor) setCursors((values) => [...values, nextCursor]);
            }}
          >
            Next page
          </button>
        </nav>
      )}
    </>
  );
}

function GameStatus({ status }: { status: OperationStatus | null }) {
  const labels = {
    COMPLETED: 'Analyzed',
    QUEUED: 'Queued',
    RUNNING: 'Running',
    RETRYING: 'Retrying',
    FAILED: 'Failed',
  };
  const label = status ? labels[status] : 'Not analyzed';
  return (
    <span className={`game-status${status === 'COMPLETED' ? ' game-status--ready' : ''}`}>
      {label}
    </span>
  );
}
