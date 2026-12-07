import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import { api, describeError } from '../../api/client';
import type { AnalysisSummary, Game } from '../../api/contracts';
import { useAction, useLoad } from '../../api/hooks';
import { usePlayer } from '../../app/player';
import { displayDate, Loading, Notice } from '../../app/ui';
import { Board } from '../../chess/board';
import { replay } from '../../chess/position';

type Scope = 'white' | 'black' | 'both';
interface Generation {
  createdCount: number;
  existingCount: number;
  reviewCount: number;
}

export function GameDetails({ id }: { id: string }) {
  const { result, reload } = useLoad(id, (signal) => api.game(id, signal));
  const [params] = useSearchParams();
  const value = params.get('beforePly');
  const beforePly = value && /^[1-9]\d*$/.test(value) ? Number(value) : 0;
  return (
    <>
      <Link to="/games" className="back-link">
        ← Back to games
      </Link>
      {result.status === 'loading' && <Loading>Loading game…</Loading>}
      {result.status === 'error' && (
        <Notice tone="error">
          {result.message}{' '}
          <button className="text-button" onClick={reload}>
            Retry
          </button>
        </Notice>
      )}
      {result.status === 'ready' && (
        <GameReview key={`${id}:${beforePly}`} game={result.data} beforePly={beforePly} />
      )}
    </>
  );
}

function GameReview({ game, beforePly }: { game: Game & { pgn: string }; beforePly: number }) {
  const { username } = usePlayer();
  const playerSide =
    username === game.whiteUsername ? 'white' : username === game.blackUsername ? 'black' : 'both';
  const [orientation, setOrientation] = useState<'white' | 'black'>(
    playerSide === 'black' ? 'black' : 'white',
  );
  const line = useMemo(() => replay(game.pgn), [game.pgn]);
  const positions = line?.moves.length ?? 0;
  const initialPly = beforePly > 0 && beforePly <= positions ? beforePly - 1 : 0;
  const [ply, setPly] = useState(initialPly);
  const fen = line?.moves[ply - 1]?.after ?? line?.start;
  const first = orientation === 'white' ? game.blackUsername : game.whiteUsername;
  const second = orientation === 'white' ? game.whiteUsername : game.blackUsername;

  return (
    <>
      <header className="page-heading detail-heading">
        <div>
          <h1>
            {game.whiteUsername} <span>vs</span> {game.blackUsername}
          </h1>
          <p className="muted">
            <time dateTime={game.endedAt}>{displayDate(game.endedAt)}</time>
            {playerSide !== 'both' && ` · You played ${playerSide}`}
          </p>
        </div>
        <a className="button secondary" href={game.sourceUrl} target="_blank" rel="noreferrer">
          View on Chess.com ↗
        </a>
      </header>
      <div className="workspace-grid">
        <section className="board-panel" aria-label="Game replay">
          {fen ? (
            <>
              <div className="board-player">
                <span className={`player-dot ${orientation === 'white' ? 'black' : 'white'}`} />
                {first}
              </div>
              <Board fen={fen} orientation={orientation} />
              <div className="board-player">
                <span className={`player-dot ${orientation}`} />
                {second}
              </div>
              <div className="board-controls" aria-label="Replay controls">
                <button
                  type="button"
                  className="button secondary control"
                  aria-label="First position"
                  disabled={!ply}
                  onClick={() => setPly(0)}
                >
                  «
                </button>
                <button
                  type="button"
                  className="button secondary control"
                  aria-label="Previous move"
                  disabled={!ply}
                  onClick={() => setPly((value) => value - 1)}
                >
                  ‹
                </button>
                <button
                  type="button"
                  className="button secondary control"
                  aria-label="Next move"
                  disabled={ply >= positions}
                  onClick={() => setPly((value) => value + 1)}
                >
                  ›
                </button>
                <button
                  type="button"
                  className="button secondary control"
                  aria-label="Last move"
                  disabled={ply >= positions}
                  onClick={() => setPly(positions)}
                >
                  »
                </button>
                <button
                  type="button"
                  className="button secondary flip"
                  onClick={() => setOrientation((side) => (side === 'white' ? 'black' : 'white'))}
                >
                  Flip board
                </button>
              </div>
              <p className="muted position-label" aria-live="polite">
                {ply === 0
                  ? 'Starting position'
                  : `Move ${Math.ceil(ply / 2)} · ${line?.moves[ply - 1]?.san}`}
              </p>
              <div className="move-list" aria-label="Played moves">
                {line?.moves.map((move, index) => (
                  <button
                    type="button"
                    key={index}
                    aria-pressed={ply === index + 1}
                    onClick={() => setPly(index + 1)}
                  >
                    {move.color === 'w' && `${Math.floor(index / 2) + 1}. `}
                    {move.san}
                  </button>
                ))}
              </div>
            </>
          ) : (
            <Notice tone="error">This stored PGN could not be played back.</Notice>
          )}
        </section>
        <AnalysisPanel
          id={game.id}
          initialScope={playerSide}
          jump={(beforePly) => setPly(Math.max(0, Math.min(positions, beforePly)))}
        />
      </div>
    </>
  );
}

function AnalysisPanel({
  id,
  initialScope,
  jump,
}: {
  id: string;
  initialScope: Scope;
  jump: (ply: number) => void;
}) {
  const [scope, setScope] = useState(initialScope);
  const [selected, setSelected] = useState<string>();
  const [status, setStatus] = useState<{ text: string; tone: 'success' | 'error' }>();
  const history = useLoad(id, (signal) => api.analyses(id, signal));
  const run = useAction();
  const list = history.result.status === 'ready' ? history.result.data : [];
  const active = list.find((entry) => entry.id === selected) ?? list[0];

  function analyze() {
    setStatus(undefined);
    run.run(
      (signal) => api.analyze(id, scope, signal),
      (result) => {
        setSelected(result.id);
        setStatus({
          tone: 'success',
          text: `${result.reused ? 'Existing analysis loaded.' : 'Analysis complete.'} ${result.mistakeCount} mistake candidates.`,
        });
        history.reload();
      },
      (error) => {
        setStatus({
          tone: 'error',
          text: `${describeError(error)} Checking analysis history for the latest status.`,
        });
        history.reload();
      },
    );
  }

  return (
    <section className="card analysis-panel">
      <h2>Game analysis</h2>
      <p className="muted">Find positions where a stronger move was available.</p>
      <label htmlFor="analysis-scope">Analyze side</label>
      <div className="input-row">
        <select
          id="analysis-scope"
          disabled={run.busy}
          value={scope}
          onChange={(event) => {
            const value = event.target.value;
            if (value === 'white' || value === 'black' || value === 'both') setScope(value);
          }}
        >
          <option value="both">Both sides</option>
          <option value="white">White</option>
          <option value="black">Black</option>
        </select>
        <button className="button primary" disabled={run.busy} onClick={analyze}>
          {run.busy ? 'Analyzing…' : 'Start analysis'}
        </button>
      </div>
      {run.busy && <Loading>Stockfish is analyzing this game…</Loading>}
      {status && <Notice tone={status.tone}>{status.text}</Notice>}
      <div className="section-heading analysis-history">
        <h3>Analysis history</h3>
        <button className="text-button" type="button" onClick={history.reload} disabled={run.busy}>
          Refresh
        </button>
      </div>
      {history.result.status === 'loading' && <Loading>Loading analysis history…</Loading>}
      {history.result.status === 'error' && <Notice tone="error">{history.result.message}</Notice>}
      {history.result.status === 'ready' && !active && (
        <p className="muted">No analyses for this game yet.</p>
      )}
      {active && (
        <>
          <label htmlFor="analysis-history">Saved analyses</label>
          <select
            id="analysis-history"
            value={active.id}
            onChange={(event) => setSelected(event.target.value)}
          >
            {list.map((entry) => (
              <option key={entry.id} value={entry.id}>
                {entry.scope.toLowerCase()} · {entry.status.toLowerCase()} ·{' '}
                {displayDate(entry.createdAt)}
              </option>
            ))}
          </select>
          {active.status === 'RUNNING' && (
            <Notice>This analysis is still running. Refresh its history to check again.</Notice>
          )}
          {active.status === 'FAILED' && (
            <Notice tone="error">
              Analysis failed
              {active.failureCode ? ` (${active.failureCode.replaceAll('_', ' ')})` : ''}. You can
              retry it.
            </Notice>
          )}
          {active.status === 'COMPLETED' && (
            <CompletedAnalysis key={active.id} summary={active} jump={jump} disabled={run.busy} />
          )}
        </>
      )}
    </section>
  );
}

function CompletedAnalysis({
  summary,
  jump,
  disabled,
}: {
  summary: AnalysisSummary;
  jump: (ply: number) => void;
  disabled: boolean;
}) {
  const details = useLoad(summary.id, (signal) => api.analysis(summary.id, signal));
  const action = useAction();
  const [progress, setProgress] = useState<Generation>();
  const [error, setError] = useState('');

  function generate() {
    if (action.busy) return;
    setError('');
    setProgress(undefined);
    action.run(
      async (signal) => {
        const total = { createdCount: 0, existingCount: 0, reviewCount: 0 };
        let afterPly = 0;
        while (true) {
          const page = await api.generate(summary.id, afterPly, signal);
          total.createdCount += page.createdCount;
          total.existingCount += page.existingCount;
          total.reviewCount += page.reviewCount;
          if (page.nextAfterPly === null) return total;
          if (page.nextAfterPly <= afterPly) throw new Error('Exercise pagination did not advance');
          afterPly = page.nextAfterPly;
        }
      },
      setProgress,
      (failure) => setError(describeError(failure)),
    );
  }

  return (
    <div className="analysis-result">
      <p className="muted">
        {summary.positions ?? 0} positions · {summary.mistakeCount} mistakes
        {summary.durationMs != null && ` · ${(summary.durationMs / 1000).toFixed(1)} s`}
      </p>
      {details.result.status === 'loading' && <Loading>Loading mistake candidates…</Loading>}
      {details.result.status === 'error' && (
        <Notice tone="error">
          {details.result.message}{' '}
          <button className="text-button" onClick={details.reload}>
            Retry
          </button>
        </Notice>
      )}
      {details.result.status === 'ready' && !details.result.data.mistakes.length && (
        <p className="muted">No significant mistakes were detected.</p>
      )}
      {details.result.status === 'ready' && details.result.data.mistakes.length > 0 && (
        <>
          <h3>Mistake candidates</h3>
          <ul className="mistakes">
            {details.result.data.mistakes.map((mistake) => (
              <li key={mistake.id}>
                <button type="button" onClick={() => jump(mistake.ply - 1)}>
                  <strong>
                    Move {mistake.moveNumber} · {mistake.color.toLowerCase()}
                  </strong>
                  <span>
                    {mistake.playedMove} → {mistake.bestMove}{' '}
                    {mistake.centipawnLoss !== null && ` · ${mistake.centipawnLoss} cp`}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
      {summary.mistakeCount > 0 && (
        <button className="button primary" disabled={action.busy || disabled} onClick={generate}>
          {action.busy ? 'Generating…' : error ? 'Retry generation' : 'Generate exercises'}
        </button>
      )}
      {action.busy && <Loading>Creating exercises from the saved analysis…</Loading>}
      {error && <Notice tone="error">{error} Saved exercises are kept when you retry.</Notice>}
      {progress && (
        <Notice tone="success">
          <strong>
            {progress.createdCount} created · {progress.existingCount} existing ·{' '}
            {progress.reviewCount} for review
          </strong>
          {progress.createdCount + progress.existingCount > 0 && (
            <p>
              <Link to="/training">Go to training →</Link>
            </p>
          )}
        </Notice>
      )}
    </div>
  );
}
