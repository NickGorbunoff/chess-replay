import { useMemo, useRef, useState } from 'react';
import type { CSSProperties, FormEvent } from 'react';
import type { Move, Square } from 'chess.js';
import { Link, useSearchParams } from 'react-router';
import { ApiError, api, describeError } from '../../api/client';
import type { HintLevel, Puzzle, TrainingHint } from '../../api/contracts';
import { useAction, useLoad } from '../../api/hooks';
import { Empty, Loading, Notice, SelectPlayer } from '../../app/ui';
import { Board } from '../../chess/board';
import { moveUci, readPosition, square } from '../../chess/position';
import { ExplanationPanel } from './explanation';
import { ReviewExercise } from './review-exercise';
import { newUuid, useLearner } from './learner';

export function Training({ username }: { username: string }) {
  const [params] = useSearchParams();
  const practice = params.get('mode') === 'practice';
  const reviewOnly = params.get('exercise') === 'review';
  return (
    <>
      <header className="page-heading">
        <h1>Training</h1>
        {username && (
          <nav className="board-controls" aria-label="Training modes">
            <Link
              className={`button ${practice ? 'secondary' : 'primary'}`}
              aria-current={practice ? undefined : 'page'}
              to="/training"
            >
              Scheduled training
            </Link>
            <Link
              className={`button ${practice ? 'primary' : 'secondary'}`}
              aria-current={practice ? 'page' : undefined}
              to="/training?mode=practice"
            >
              Free practice
            </Link>
            <Link className="button secondary" to="/training/history">
              Attempt history
            </Link>
          </nav>
        )}
        {username && (
          <p className="muted">
            {practice && reviewOnly
              ? 'Explore saved review exercises without changing your progress or review dates.'
              : practice
                ? 'Practice any exercise without changing your progress or review dates.'
                : 'Solve new and due puzzles. Your attempts and review dates are saved.'}
          </p>
        )}
      </header>
      {!username ? (
        <SelectPlayer />
      ) : practice ? (
        <PracticeSession key={String(reviewOnly)} username={username} reviewOnly={reviewOnly} />
      ) : (
        <LearnerSession username={username} />
      )}
    </>
  );
}

function LearnerSession({ username }: { username: string }) {
  const learner = useLearner(username);
  if (learner.result.status === 'loading') return <Loading>Connecting training profile…</Loading>;
  if (learner.result.status === 'error') {
    return (
      <Notice tone="error">
        {learner.result.message}{' '}
        <button className="text-button" onClick={learner.reload}>
          Retry
        </button>
      </Notice>
    );
  }
  const { id, remembered } = learner.result.data;
  return (
    <>
      {!remembered && (
        <Notice>
          This browser could not save your training identity. This session’s progress will be
          unavailable after a reload.
        </Notice>
      )}
      <ScheduledSession key={id} learnerId={id} username={username} />
    </>
  );
}

function ScheduledSession({ learnerId, username }: { learnerId: string; username: string }) {
  const [cursor, setCursor] = useState<string>();
  const [index, setIndex] = useState(0);
  const [number, setNumber] = useState(1);
  const [finished, setFinished] = useState(false);
  const page = useLoad(`${learnerId}:${cursor ?? ''}`, (signal) =>
    api.trainingQueue(learnerId, signal, cursor),
  );
  const progress = useLoad(learnerId, (signal) => api.trainingProgress(learnerId, signal));

  function refresh() {
    setIndex(0);
    setCursor(undefined);
    setNumber(1);
    setFinished(false);
    page.reload();
    progress.reload();
  }

  let content;
  if (page.result.status === 'loading') content = <Loading>Loading training queue…</Loading>;
  else if (page.result.status === 'error') {
    content = (
      <Notice tone="error">
        {page.result.message}{' '}
        <button className="text-button" onClick={refresh}>
          Retry
        </button>
      </Notice>
    );
  } else {
    const { puzzles, nextCursor } = page.result.data;
    const puzzle = puzzles[index];
    if (finished || !puzzle) {
      content = (
        <Empty title={finished ? 'End of the training queue' : 'No puzzles due or new'}>
          <p>
            Skipped puzzles return when you refresh the queue. You can also use free practice at any
            time.
          </p>
          <button className="button primary" onClick={refresh}>
            Refresh queue
          </button>
        </Empty>
      );
    } else {
      content = (
        <PuzzlePlay
          key={`${puzzle.id}:${puzzle.cycleId}`}
          puzzle={{ ...puzzle, playerUsername: username }}
          number={number}
          scheduled={{
            learnerId,
            cycleId: puzzle.cycleId,
            hintLevel: puzzle.hintLevel,
            availability: puzzle.availability,
            refresh,
          }}
          onCheck={progress.reload}
          advance={() => {
            if (index + 1 < puzzles.length) setIndex((value) => value + 1);
            else if (nextCursor) {
              setIndex(0);
              setCursor(nextCursor);
            } else setFinished(true);
            setNumber((value) => value + 1);
          }}
        />
      );
    }
  }
  return (
    <>
      {progress.result.status === 'ready' && (
        <p className="muted" role="status">
          {progress.result.data.duePuzzles} due now · {progress.result.data.newPuzzles} new
        </p>
      )}
      {progress.result.status === 'error' && (
        <Notice tone="error">
          {progress.result.message}{' '}
          <button className="text-button" onClick={progress.reload}>
            Retry progress
          </button>
        </Notice>
      )}
      {content}
    </>
  );
}

function PracticeSession({ username, reviewOnly }: { username: string; reviewOnly: boolean }) {
  const [cursor, setCursor] = useState<string>();
  const [index, setIndex] = useState(0);
  const [number, setNumber] = useState(1);
  const [finished, setFinished] = useState(false);
  const [solved, setSolved] = useState(0);
  const [attempted, setAttempted] = useState(0);
  const page = useLoad(`${username}:${cursor ?? ''}`, (signal) =>
    api.puzzles(username, 12, signal, cursor, reviewOnly),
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
      <Empty title={reviewOnly ? 'No review exercises' : 'No ready puzzles'}>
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

type BoardPuzzle = Pick<Puzzle, 'id' | 'initialFen' | 'color' | 'moveNumber' | 'playerUsername'>;

interface ScheduledPlay {
  learnerId: string;
  cycleId: string | null;
  hintLevel: number;
  availability: 'new' | 'due';
  refresh: () => void;
}

const reviewDate = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' });
const promotionNames: Record<string, string> = { q: 'Queen', r: 'Rook', b: 'Bishop', n: 'Knight' };

function PuzzlePlay({
  puzzle,
  number,
  totals,
  advance,
  onCheck,
  scheduled,
}: {
  puzzle: BoardPuzzle;
  number: number;
  totals?: { solved: number; attempted: number };
  scheduled?: ScheduledPlay;
  advance: () => void;
  onCheck: (correct: boolean) => void;
}) {
  const board = useMemo(() => readPosition(puzzle.initialFen), [puzzle.initialFen]);
  const [selected, setSelected] = useState<Square>();
  const [promotion, setPromotion] = useState<Move[]>([]);
  const [solvedFen, setSolvedFen] = useState<string>();
  const [solvedAttempt, setSolvedAttempt] = useState<string>();
  const [hintLevel, setHintLevel] = useState(scheduled?.hintLevel ?? 0);
  const [hint, setHint] = useState<TrainingHint>();
  const [requestingHint, setRequestingHint] = useState(false);
  const [hintError, setHintError] = useState('');
  const [feedback, setFeedback] = useState<{ text: string; tone: 'error' | 'success' | 'info' }>();
  const [input, setInput] = useState('');
  const [retry, setRetry] = useState(false);
  const [stale, setStale] = useState(false);
  const cycleId = useRef(scheduled?.cycleId ?? null);
  const pending = useRef<{ move: Move; key: string } | null>(null);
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
  const locked = action.busy || Boolean(solvedFen) || retry || stale;
  const shownHintLevel = hint?.level ?? 0;
  const canClearMove = !locked && Boolean(selected || promotion.length || feedback || input);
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

  const revealedMove =
    hint?.level === 2 ? hint.move : hint?.level === 3 ? hint.explanation.solution.uci : undefined;
  const highlightedSquare = !solvedFen && hint?.level === 1 ? hint.from : undefined;
  if (highlightedSquare) {
    squareStyles[highlightedSquare] = {
      ...squareStyles[highlightedSquare],
      boxShadow: 'inset 0 0 0 4px #a66514',
    };
  }

  function requestHint(level: HintLevel) {
    if (!scheduled || action.busy || retry || stale || (solvedAttempt && level !== 3)) return;
    setRequestingHint(true);
    setHintError('');
    action.run(
      (signal) =>
        api.trainingHint(
          puzzle.id,
          scheduled.learnerId,
          solvedAttempt
            ? { level: 3, attemptId: solvedAttempt }
            : { level, cycleId: cycleId.current },
          signal,
        ),
      (result) => {
        setRequestingHint(false);
        setHint(result);
        setHintLevel(result.hintLevel);
        setSelected(undefined);
        setPromotion([]);
      },
      (error) => {
        setRequestingHint(false);
        setHintError(describeError(error));
        if (error instanceof ApiError && ['stale_cycle', 'review_not_due'].includes(error.code))
          setStale(true);
      },
    );
  }

  function playRevealed() {
    if (!revealedMove) return;
    const from = square(revealedMove.slice(0, 2));
    const to = square(revealedMove.slice(2, 4));
    if (from && to) propose(from, to, revealedMove[4]);
  }

  function send(move: Move) {
    setPromotion([]);
    setSelected(undefined);
    setFeedback(undefined);
    setRetry(false);

    function showOutcome(
      correct: boolean,
      outcome: string,
      nextReviewAt?: string | null,
      assistance = 0,
    ) {
      onCheck(correct);
      if (correct) setSolvedFen(move.after);
      if (outcome === 'unrated') {
        setFeedback({
          text: 'This legal move was outside the saved analysis. Try another move.',
          tone: 'info',
        });
      } else if (correct) {
        const next = nextReviewAt
          ? ` Next review: ${reviewDate.format(new Date(nextReviewAt))}.`
          : nextReviewAt === null
            ? ' Puzzle mastered.'
            : '';
        const solved = assistance
          ? 'Correct! Assisted solution.'
          : 'Correct! You found a strong move.';
        setFeedback({ text: `${solved}${next}`, tone: 'success' });
      } else {
        setFeedback({
          text: 'That move is legal, but it does not solve this puzzle. Try again.',
          tone: 'error',
        });
      }
    }

    function failed(error: unknown) {
      if (
        scheduled &&
        error instanceof ApiError &&
        ['stale_cycle', 'review_not_due', 'idempotency_conflict'].includes(error.code)
      ) {
        pending.current = null;
        setStale(true);
      } else if (
        scheduled &&
        (!(error instanceof ApiError) ||
          error.status === 0 ||
          error.status === 429 ||
          error.status >= 500)
      ) {
        setRetry(true);
      } else {
        pending.current = null;
      }
      setFeedback({
        tone: 'error',
        text:
          error instanceof ApiError && error.code === 'illegal_move'
            ? 'The server rejected that move as illegal. Try another move.'
            : describeError(error),
      });
    }

    if (!scheduled) {
      action.run(
        (signal) => api.checkMove(puzzle.id, moveUci(move), signal),
        ({ correct, outcome }) => showOutcome(correct, outcome),
        failed,
      );
      return;
    }
    const current = pending.current ?? { move, key: newUuid() };
    pending.current = current;
    action.run(
      (signal) =>
        api.trainingAttempt(
          {
            learnerId: scheduled.learnerId,
            puzzleId: puzzle.id,
            cycleId: cycleId.current,
            move: moveUci(current.move),
            idempotencyKey: current.key,
          },
          signal,
        ),
      (result) => {
        pending.current = null;
        cycleId.current = result.cycleId;
        setHintLevel(result.hintLevel);
        if (result.correct) setSolvedAttempt(result.id);
        showOutcome(
          result.correct,
          result.outcome.toLowerCase(),
          result.nextReviewAt,
          result.hintLevel,
        );
      },
      failed,
    );
  }

  function submit(move: Move) {
    if (!locked) send(move);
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
          highlightedSquare={highlightedSquare}
          arrows={
            !solvedFen && revealedMove
              ? [
                  {
                    startSquare: revealedMove.slice(0, 2),
                    endSquare: revealedMove.slice(2, 4),
                    color: '#a66514',
                  },
                ]
              : undefined
          }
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
          {!solvedFen && (
            <>
              <button
                className="button secondary"
                type="button"
                disabled={!canClearMove}
                onClick={() => {
                  setSelected(undefined);
                  setPromotion([]);
                  setFeedback(undefined);
                  setInput('');
                }}
              >
                Clear move
              </button>
              <button
                className="button secondary"
                type="button"
                disabled={action.busy || retry}
                onClick={advance}
              >
                Skip puzzle →
              </button>
            </>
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
          <span className="pill">
            {scheduled
              ? scheduled.availability === 'new'
                ? 'New'
                : 'Due for review'
              : `Move ${puzzle.moveNumber}`}
          </span>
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
        {scheduled && (
          <section aria-label="Puzzle assistance" className="puzzle-explanation">
            {!solvedFen && (
              <p className="muted">
                A piece hint keeps your review stage. Revealing the move or explanation resets it.
                An assisted solve schedules a new review tomorrow.
              </p>
            )}
            {hintLevel > 0 && <p role="status">Assistance recorded · Level {hintLevel}</p>}
            {highlightedSquare && <p>Look at the piece on {highlightedSquare}.</p>}
            {!solvedFen && hint?.level === 2 && hint.promotion && (
              <p>Promote to {promotionNames[hint.promotion]}.</p>
            )}
            <div className="board-controls">
              {!solvedFen && (
                <>
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => requestHint(1)}
                    disabled={locked || shownHintLevel >= 1}
                  >
                    Hint
                  </button>
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() => requestHint(2)}
                    disabled={locked || hintLevel < 1 || shownHintLevel >= 2}
                  >
                    Show best move
                  </button>
                </>
              )}
              <button
                type="button"
                className="button secondary"
                onClick={() => requestHint(3)}
                disabled={
                  action.busy ||
                  retry ||
                  stale ||
                  shownHintLevel >= 3 ||
                  (!solvedAttempt && hintLevel < 2)
                }
              >
                Explain why
              </button>
              {!solvedFen && revealedMove && (
                <button
                  type="button"
                  className="button secondary"
                  disabled={locked || Boolean(promotion.length)}
                  onClick={playRevealed}
                >
                  Play revealed move
                </button>
              )}
            </div>
            {hintError && <Notice tone="error">{hintError}</Notice>}
          </section>
        )}
        {hint?.level === 3 && (
          <ExplanationPanel
            key={hint.explanation.solution.uci}
            explanation={hint.explanation}
            fen={puzzle.initialFen}
            orientation={orientation}
          />
        )}
        {action.busy && (
          <Loading>{requestingHint ? 'Loading assistance…' : 'Checking your move…'}</Loading>
        )}
        {feedback && <Notice tone={feedback.tone}>{feedback.text}</Notice>}
        {retry && (
          <button
            className="button secondary"
            disabled={action.busy}
            onClick={() => {
              if (pending.current) send(pending.current.move);
            }}
          >
            Retry same move
          </button>
        )}
        {stale && scheduled && (
          <button className="button secondary" onClick={scheduled.refresh}>
            Refresh queue
          </button>
        )}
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
        {totals && (
          <div className="session-summary">
            <h3>This session</h3>
            <span>{totals.solved} solved</span>
            <span>{totals.attempted} moves checked</span>
          </div>
        )}
      </aside>
    </div>
  );
}
