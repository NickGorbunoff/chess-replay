import { useMemo, useState } from 'react';
import type { ChessExplanation } from '../../api/contracts';
import { Board } from '../../chess/board';
import { readPosition } from '../../chess/position';

export function ExplanationPanel({
  explanation,
  fen,
  orientation,
}: {
  explanation: ChessExplanation;
  fen: string;
  orientation: 'white' | 'black';
}) {
  const [ply, setPly] = useState(0);
  const positions = useMemo(() => {
    const board = readPosition(fen);
    if (!board) return [];
    try {
      return explanation.continuation.map(({ uci }) => board.move(uci).after);
    } catch {
      return [];
    }
  }, [fen, explanation.continuation]);
  return (
    <section className="puzzle-explanation" aria-label="Move explanation">
      <h3>Why this move?</h3>
      <p>
        Played <strong>{explanation.played.san}</strong> · Recommended{' '}
        <strong>{explanation.solution.san}</strong>
      </p>
      {explanation.evaluation && <p>{explanation.evaluation}</p>}
      {explanation.observations.length > 0 && (
        <ul>
          {explanation.observations.map((observation, index) => (
            <li key={index}>{observation}</li>
          ))}
        </ul>
      )}
      {explanation.takeaway && <p>{explanation.takeaway}</p>}
      {positions.length > 0 && (
        <details>
          <summary>Replay verified line</summary>
          <p>{explanation.continuation.map(({ san }) => san).join(' ')}</p>
          <Board fen={positions[ply - 1] ?? fen} orientation={orientation} />
          <div className="board-controls">
            <button
              type="button"
              className="button secondary"
              onClick={() => setPly(ply - 1)}
              disabled={ply === 0}
            >
              Previous replay move
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() => setPly(ply + 1)}
              disabled={ply === positions.length}
            >
              Next replay move
            </button>
          </div>
          <p aria-live="polite">
            {ply ? explanation.continuation[ply - 1].san : 'Starting position'}
          </p>
        </details>
      )}
      {explanation.limitations.map((limitation) => (
        <p className="muted" key={limitation}>
          {limitation}
        </p>
      ))}
    </section>
  );
}
