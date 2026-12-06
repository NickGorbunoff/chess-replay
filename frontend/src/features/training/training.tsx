import { useMemo, useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import type { Move, Square } from 'chess.js';
import { Link } from 'react-router';
import { ApiError, api, describeError } from '../../api/client';
import type { Puzzle } from '../../api/contracts';
import { useAction, useLoad } from '../../api/hooks';
import { Empty, Loading, Notice, SelectPlayer } from '../../app/ui';
import { Board } from '../../chess/board';
import { moveUci, readPosition, square } from '../../chess/position';
import { ReviewExercise } from './review-exercise';

export function Training({ username }: { username: string }) {
  return (
    <>
      <header className="page-heading">
        <h1>Training</h1>
        <p className="muted">Find a stronger move in a position from your own games.</p>
      </header>
      {username ? <Session username={username} /> : <SelectPlayer />}
    </>
  );
}

function Session({ username }: { username: string }) {
  const [cursor, setCursor] = useState<string>();
  const [index, setIndex] = useState(0);
  const [number, setNumber] = useState(1);
  const [finished, setFinished] = useState(false);
  const [solved, setSolved] = useState(0);
  const [attempted, setAttempted] = useState(0);
  const page = useLoad(`${username}:${cursor ?? ''}`, (signal) =>
    api.puzzles(username, 12, signal, cursor),
  );

  if (page.result.status === 'loading') return <Loading>Loading puzzles…</Loading>;
  if (page.result.status === 'error')
    return (
      <Notice tone="error">
        {page.result.message}{' '}
        <button className="text-button" onClick={page.reload}>
          Retry
        </button>
      </Notice>
    );
  const { puzzles, nextCursor } = page.result.data;

  function advance() {
    if (index + 1 < puzzles.length) setIndex((value) => value + 1);
    else if (nextCursor) {
      setCursor(nextCursor);
      setIndex(0);
    } else {
      setFinished(true);
      return;
    }
    setNumber((value) => value + 1);
  }

  if (finished)
    return (
      <Empty title="End of the puzzle queue">
        <p>
          {solved} solved · {attempted} moves checked this session
        </p>
        <button
          className="button primary"
          onClick={() => {
            setCursor(undefined);
            setIndex(0);
            setNumber(1);
            setFinished(false);
            setSolved(0);
            setAttempted(0);
            page.reload();
          }}
        >
          Start a new session
        </button>
      </Empty>
    );
  const current = puzzles[index];
  if (!current)
    return (
      <Empty title="No ready puzzles">
        <p>Analyze one of @{username}’s games and generate puzzles for their side.</p>
        <Link className="button primary" to="/games">
          Open games
        </Link>
      </Empty>
    );

  if (current.mode === 'review')
    return <ReviewExercise key={current.id} puzzle={current} number={number} advance={advance} />;

  return (
    <PuzzlePlay
      key={current.id}
      puzzle={current}
      number={number}
      totals={{ solved, attempted }}
      advance={advance}
      onCheck={(correct) => {
        setAttempted((value) => value + 1);
        if (correct) setSolved((value) => value + 1);
      }}
    />
  );
}

const promotionNames: Record<string, string> = { q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight' };

function PuzzlePlay({
  puzzle,
  number,
  totals,
  advance,
  onCheck,
}: {
  puzzle: Puzzle;
  number: number;
  totals: { solved: number; attempted: number };
  advance: () => void;
  onCheck: (correct: boolean) => void;
}) {
  const board = useMemo(() => readPosition(puzzle.initialFen), [puzzle.initialFen]);
  const [selected, setSelected] = useState<Square>();
  const [promotion, setPromotion] = useState<Move[]>([]);
  const [solvedFen, setSolvedFen] = useState<string>();
  const [feedback, setFeedback] = useState<{ text: string; tone: 'error' | 'success' | 'info' }>();
  const [input, setInput] = useState('');
  const action = useAction();
  const orientation = puzzle.color === 'WHITE' ? 'white' : 'black';
  if (!board || board.turn() !== (orientation === 'white' ? 'w' : 'b')) {
    return (
      <Empty title="This puzzle position is unavailable">
        <button className="button primary" onClick={advance}>
          Skip puzzle
        </button>
      </Empty>
    );
  }
  const position = board;
  const locked = action.busy || Boolean(solvedFen);
  const squareStyles: Record<string, CSSProperties> = {};
  if (selected && !solvedFen) {
    squareStyles[selected] = { boxShadow: 'inset 0 0 0 4px #d4ae55', backgroundColor: '#c4b96c' };
    for (const move of position.moves({ square: selected, verbose: true })) {
      squareStyles[move.to] = {
        backgroundImage: move.captured
          ? 'radial-gradient(transparent 62%, #29463388 63%, #29463388 72%, transparent 73%)'
          : 'radial-gradient(circle, #29463385 20%, transparent 22%)',
      };
    }
  }

  function submit(move: Move) {
    if (locked) return;
    setPromotion([]);
    setSelected(undefined);
    setFeedback(undefined);
    action.run(
      (signal) => api.checkMove(puzzle.id, moveUci(move), signal),
      ({ correct, outcome }) => {
        onCheck(correct);
        if (correct) setSolvedFen(move.after);
        if (outcome === 'unrated') {
          setFeedback({
            text: 'This legal move was outside the saved analysis. Try another move.',
            tone: 'info',
          });
          return;
        }
        setFeedback(
          correct
            ? { text: 'Correct! You found a strong move.', tone: 'success' }
            : {
                text: 'That move is legal, but it does not solve this puzzle. Try again.',
                tone: 'error',
              },
        );
      },
      (error) =>
        setFeedback({
          tone: 'error',
          text:
            error instanceof ApiError && error.code === 'illegal_move'
              ? 'The server rejected that move as illegal. Try another move.'
              : describeError(error),
        }),
    );
  }

  function propose(from: Square, to: Square, piece?: string) {
    if (locked || promotion.length) return;
    const legal = position.moves({ square: from, verbose: true }).filter((move) => move.to === to);
    if (!legal.length) {
      setFeedback({ tone: 'error', text: 'That move is illegal in this position.' });
      return;
    }
    if (!piece && legal.length > 1) {
      setFeedback(undefined);
      setPromotion(legal);
      return;
    }
    const selectedMove = legal.find((move) => (move.promotion ?? '') === (piece ?? ''));
    if (selectedMove) submit(selectedMove);
    else setFeedback({ tone: 'error', text: 'That promotion is illegal in this position.' });
  }

  function click(target: Square) {
    if (locked || promotion.length) return;
    if (target === selected) setSelected(undefined);
    else if (position.get(target)?.color === position.turn()) {
      setSelected(target);
      setFeedback(undefined);
    } else if (selected) propose(selected, target);
  }

  function submitText(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const uci = input.trim().toLowerCase();
    const from = square(uci.slice(0, 2));
    const to = square(uci.slice(2, 4));
    if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci) || !from || !to) {
      setFeedback({ tone: 'error', text: 'Enter a UCI move like e2e4 or a7a8n.' });
      return;
    }
    propose(from, to, uci[4]);
  }

  return (
    <div className="workspace-grid training-grid">
      <section className="board-panel" aria-label="Puzzle board">
        <div className="board-player">
          <span className={`player-dot ${orientation}`} />@{puzzle.playerUsername}
          <span className="turn-label">
            {solvedFen ? 'Solved' : `${orientation === 'white' ? 'White' : 'Black'} to move`}
          </span>
        </div>
        <Board
          fen={solvedFen ?? puzzle.initialFen}
          orientation={orientation}
          squareStyles={squareStyles}
          canDragPiece={({ square: source }) => {
            const from = square(source);
            return (
              !locked &&
              !promotion.length &&
              from !== undefined &&
              position.get(from)?.color === position.turn()
            );
          }}
          onSquareClick={({ square: name }) => {
            const target = square(name);
            if (target) click(target);
          }}
          onPieceDrag={({ square: source }) => setSelected(square(source))}
          onPieceDragCancel={() => setSelected(undefined)}
          onPieceDrop={({ sourceSquare, targetSquare }) => {
            const from = square(sourceSquare);
            const to = square(targetSquare);
            if (from && to && from !== to) propose(from, to);
            // Keep the board controlled until the server confirms the move.
            return false;
          }}
        />
        <div className="board-controls training-controls">
          <button
            className="button secondary"
            type="button"
            disabled={locked}
            onClick={() => {
              setSelected(undefined);
              setPromotion([]);
              setFeedback(undefined);
              setInput('');
            }}
          >
            Reset position
          </button>
          {!solvedFen && (
            <button
              className="button secondary"
              type="button"
              disabled={action.busy}
              onClick={advance}
            >
              Skip puzzle →
            </button>
          )}
          {solvedFen && (
            <button className="button primary" type="button" onClick={advance}>
              Next puzzle →
            </button>
          )}
        </div>
      </section>
      <aside className="card training-panel">
        <div className="section-heading">
          <h2>Puzzle {number}</h2>
          <span className="pill">Move {puzzle.moveNumber}</span>
        </div>
        <p className="muted">Select or drag a piece to play your move.</p>
        {promotion.length > 0 && (
          <fieldset className="promotion">
            <legend>Promote pawn to</legend>
            {promotion.map(
              (move) =>
                move.promotion &&
                move.promotion in promotionNames && (
                  <button
                    className="button secondary"
                    type="button"
                    key={move.promotion}
                    onClick={() => submit(move)}
                  >
                    {promotionNames[move.promotion]}
                  </button>
                ),
            )}
            <button className="text-button" type="button" onClick={() => setPromotion([])}>
              Cancel promotion
            </button>
          </fieldset>
        )}
        {action.busy && <Loading>Checking your move…</Loading>}
        {feedback && <Notice tone={feedback.tone}>{feedback.text}</Notice>}
        <details className="coordinate-form">
          <summary>Enter a move by coordinates</summary>
          <form onSubmit={submitText}>
            <label htmlFor="move-input">UCI move</label>
            <div className="input-row">
              <input
                id="move-input"
                value={input}
                placeholder="e2e4"
                autoCapitalize="none"
                spellCheck={false}
                autoComplete="off"
                disabled={locked || Boolean(promotion.length)}
                onChange={(event) => setInput(event.target.value)}
              />
              <button
                type="submit"
                className="button secondary"
                disabled={locked || Boolean(promotion.length)}
              >
                Check move
              </button>
            </div>
          </form>
        </details>
        <div className="session-summary">
          <h3>This session</h3>
          <span>{totals.solved} solved</span>
          <span>{totals.attempted} moves checked</span>
        </div>
      </aside>
    </div>
  );
}
