import { useMemo, useState } from 'react';
import { api } from '../../api/client';
import type { Puzzle } from '../../api/contracts';
import { useLoad } from '../../api/hooks';
import { Loading, Notice } from '../../app/ui';
import { Board } from '../../chess/board';
import { readPosition } from '../../chess/position';

export function ReviewExercise({
  puzzle,
  number,
  advance,
}: {
  puzzle: Puzzle;
  number: number;
  advance: () => void;
}) {
  const { result, reload } = useLoad(puzzle.id, (signal) => api.review(puzzle.id, signal));
  const [selected, setSelected] = useState(0);
  const [ply, setPly] = useState(0);
  const lines = result.status === 'ready' ? result.data.lines : undefined;
  const variation = lines?.[selected]?.variation;
  const positions = useMemo(() => {
    const board = readPosition(puzzle.initialFen);
    if (!board || !variation) return [];
    try {
      return variation.map((move) => board.move(move));
    } catch {
      return [];
    }
  }, [puzzle.initialFen, variation]);
  const orientation = puzzle.color === 'WHITE' ? 'white' : 'black';

  return (
    <div className="workspace-grid training-grid">
      <section className="board-panel" aria-label="Review board">
        <div className="board-player">
          <span className={`player-dot ${orientation}`} />@{puzzle.playerUsername}
        </div>
        <Board fen={positions[ply - 1]?.after ?? puzzle.initialFen} orientation={orientation} />
        <div className="board-controls" aria-label="Variation controls">
          <button
            className="button secondary"
            onClick={() => setPly((value) => value - 1)}
            disabled={ply === 0}
          >
            Previous move
          </button>
          <button
            className="button secondary"
            onClick={() => setPly((value) => value + 1)}
            disabled={ply >= positions.length}
          >
            Next move
          </button>
          <button className="button primary" onClick={advance}>
            Next exercise →
          </button>
        </div>
      </section>
      <aside className="card training-panel">
        <div className="section-heading">
          <h2>Review {number}</h2>
          <span className="pill">Move {puzzle.moveNumber}</span>
        </div>
        <p className="muted">
          Compare the played move with the available lines. This exercise runs without scoring.
        </p>
        {result.status === 'loading' && <Loading>Loading review…</Loading>}
        {result.status === 'error' && (
          <Notice tone="error">
            {result.message}{' '}
            <button className="text-button" onClick={reload}>
              Retry
            </button>
          </Notice>
        )}
        {result.status === 'ready' && (
          <ul className="mistakes">
            {result.data.lines.map((line, index) => (
              <li key={line.move}>
                <button
                  type="button"
                  aria-pressed={selected === index}
                  onClick={() => {
                    setSelected(index);
                    setPly(0);
                  }}
                >
                  <strong>
                    {line.move === result.data.playedMove ? 'Played' : 'Alternative'} · {line.move}
                  </strong>
                  <span>
                    {line.evaluation.kind === 'cp'
                      ? `${line.evaluation.value} cp`
                      : line.evaluation.winning
                        ? `Mate in ${Math.abs(line.evaluation.value)}`
                        : `Mated in ${Math.abs(line.evaluation.value)}`}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        )}
        <p className="muted" aria-live="polite">
          {ply === 0 ? 'Starting position' : positions[ply - 1]?.san}
        </p>
      </aside>
    </div>
  );
}
