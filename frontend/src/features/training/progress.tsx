import { useState } from 'react';
import { Link } from 'react-router';
import { api } from '../../api/client';
import { useLoad } from '../../api/hooks';
import { displayDate, Empty, Loading, Notice, SelectPlayer } from '../../app/ui';
import { useLearner } from './learner';

export function TrainingProgressCard({ username }: { username: string }) {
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
  return <ProgressDetails learnerId={learner.result.data.id} />;
}

function ProgressDetails({ learnerId }: { learnerId: string }) {
  const progress = useLoad(learnerId, (signal) => api.trainingProgress(learnerId, signal));
  if (progress.result.status === 'loading') return <Loading>Loading training progress…</Loading>;
  if (progress.result.status === 'error') {
    return (
      <Notice tone="error">
        {progress.result.message}{' '}
        <button className="text-button" onClick={progress.reload}>
          Retry
        </button>
      </Notice>
    );
  }
  const stats = progress.result.data;
  return (
    <section className="card empty training-progress">
      <h2>Training progress</h2>
      <dl>
        {[
          ['New puzzles', stats.newPuzzles],
          ['Reviews due now', stats.duePuzzles],
          ['Upcoming reviews', stats.scheduledPuzzles],
          ['Mastered puzzles', stats.masteredPuzzles],
          ['Completed attempts', stats.totalAttempts],
          ['Independent solutions', stats.correctUnassisted],
          ['Assisted solutions', stats.correctAssisted],
          ['Incorrect attempts', stats.incorrectAttempts],
          ['Hinted cycles', stats.hintedCycles],
          [
            'Independent accuracy',
            stats.accuracy === null ? '—' : `${Math.round(stats.accuracy * 100)}%`,
          ],
        ].map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <Link to="/training/history">View attempt history →</Link>
    </section>
  );
}

export function TrainingHistory({ username }: { username: string }) {
  return (
    <>
      <header className="page-heading">
        <h1>Training history</h1>
        <Link to="/training">Back to training</Link>
      </header>
      {username ? <LearnerHistory key={username} username={username} /> : <SelectPlayer />}
    </>
  );
}

function LearnerHistory({ username }: { username: string }) {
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
  return <HistoryList key={learner.result.data.id} learnerId={learner.result.data.id} />;
}

function HistoryList({ learnerId }: { learnerId: string }) {
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors.at(-1);
  const history = useLoad(`${learnerId}:${cursor ?? ''}`, (signal) =>
    api.trainingHistory(learnerId, signal, cursor),
  );
  if (history.result.status === 'loading') return <Loading>Loading attempts…</Loading>;
  if (history.result.status === 'error') {
    return (
      <Notice tone="error">
        {history.result.message}{' '}
        <button className="text-button" onClick={history.reload}>
          Retry
        </button>
      </Notice>
    );
  }
  const { attempts, nextCursor } = history.result.data;
  if (!attempts.length) return <Empty title="No completed attempts" />;
  return (
    <>
      <section className="card empty training-progress">
        <h2>Attempts</h2>
        <ul className="mistakes">
          {attempts.map((attempt) => (
            <li key={attempt.id}>
              <Link to={`/games/${attempt.gameId}?beforePly=${attempt.ply}`}>
                Move {attempt.moveNumber} · {attempt.color.toLowerCase()}
              </Link>
              <span>
                {' '}
                · {attempt.move} · {attempt.outcome.toLowerCase()}
                {attempt.hintLevel > 0 && ` · assisted (level ${attempt.hintLevel})`} ·{' '}
                <time dateTime={attempt.attemptedAt}>{displayDate(attempt.attemptedAt)}</time>
              </span>
            </li>
          ))}
        </ul>
      </section>
      <div className="board-controls">
        <button
          className="button secondary"
          disabled={cursors.length === 1}
          onClick={() => setCursors((value) => value.slice(0, -1))}
        >
          Previous page
        </button>
        {nextCursor && (
          <button
            className="button secondary"
            onClick={() => setCursors((value) => [...value, nextCursor])}
          >
            Next page
          </button>
        )}
      </div>
    </>
  );
}
