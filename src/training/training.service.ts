import { Inject, Injectable } from '@nestjs/common';
import { AnalyzerError } from '../analysis/analysis-contract.js';
import {
  explanationProvider,
  type ExplanationProvider,
} from '../explanations/explanation-provider.js';
import {
  acceptedHintMove,
  puzzleExplanationContext,
} from '../explanations/puzzle-explanation-context.js';
import { PuzzlesRepository } from '../puzzles/puzzles.repository.js';
import { PuzzleError, PuzzlesService } from '../puzzles/puzzles.service.js';
import { type HintLevel, reviewStatus } from './schedule.js';
import { TrainingClock } from './training-clock.js';
import { TrainingError } from './training-error.js';
import {
  type HistoryCursor,
  type QueueCursor,
  type ReviewCycle,
  type Submission,
  TrainingRepository,
} from './training.repository.js';

async function database<T>(query: Promise<T>): Promise<T> {
  try {
    return await query;
  } catch (error) {
    if (error instanceof TrainingError) throw error;
    throw new TrainingError('database_error', { cause: error });
  }
}

@Injectable()
export class TrainingService {
  constructor(
    private readonly repository: TrainingRepository,
    private readonly puzzles: PuzzlesService,
    private readonly clock: TrainingClock,
    private readonly puzzleData: PuzzlesRepository,
    @Inject(explanationProvider) private readonly explanations: ExplanationProvider,
  ) {}

  learner(browserId: string, username: string) {
    return database(this.repository.learnerFor(browserId, username));
  }

  private async requireLearner(id: string) {
    const learner = await database(this.repository.learner(id));
    if (!learner) throw new TrainingError('learner_not_found');
    return learner;
  }

  async submit(input: Submission, signal: AbortSignal) {
    const learner = await this.requireLearner(input.learnerId);
    const saved = await database(this.repository.savedAttempt(input));
    if (saved) return saved;
    if (!(await database(this.repository.puzzleEligible(learner.username, input.puzzleId)))) {
      throw new TrainingError('puzzle_not_found');
    }
    const current = await database(this.repository.currentReview(input.learnerId, input.puzzleId));
    const status = reviewStatus(current, this.clock.now());
    if (
      (current?.cycleId ?? null) !== input.cycleId ||
      status === 'scheduled' ||
      status === 'mastered'
    ) {
      // A retry can arrive while the first request is committing between these reads.
      const replay = await database(this.repository.savedAttempt(input));
      if (replay) return replay;
      throw new TrainingError(
        (current?.cycleId ?? null) !== input.cycleId ? 'stale_cycle' : 'review_not_due',
      );
    }
    const checked = await this.puzzles.check(input.puzzleId, input.move, signal);
    const outcome =
      checked.outcome === 'correct'
        ? 'CORRECT'
        : checked.outcome === 'incorrect'
          ? 'INCORRECT'
          : 'UNRATED';
    return database(this.repository.record(input, outcome));
  }

  async hint(input: ReviewCycle, level: HintLevel, signal: AbortSignal, attemptId?: string) {
    const learner = await this.requireLearner(input.learnerId);
    if (!(await database(this.repository.puzzleEligible(learner.username, input.puzzleId)))) {
      throw new TrainingError('puzzle_not_found');
    }
    const attempt = attemptId
      ? await database(this.repository.solvedAttempt(learner.id, input.puzzleId, attemptId))
      : null;
    if (attemptId && !attempt) throw new TrainingError('attempt_not_found');
    if (!attempt) {
      const current = await database(this.repository.currentReview(learner.id, input.puzzleId));
      if ((current?.cycleId ?? null) !== input.cycleId) throw new TrainingError('stale_cycle');
      const status = reviewStatus(current, this.clock.now());
      if (status === 'scheduled' || status === 'mastered')
        throw new TrainingError('review_not_due');
    }
    const puzzle = await database(this.puzzleData.hintContext(input.puzzleId));
    if (!puzzle) throw new TrainingError('puzzle_not_found');
    let content;
    try {
      const move = acceptedHintMove(puzzle);
      const from = move.slice(0, 2);
      if (level === 1) content = { level, from };
      else if (level === 2)
        content = { level, from, to: move.slice(2, 4), move, promotion: move[4] ?? null };
      else
        content = {
          level,
          explanation: await this.explanations.explain(
            puzzleExplanationContext(puzzle, move),
            signal,
          ),
        };
    } catch (error) {
      if (error instanceof PuzzleError) throw error;
      if (error instanceof AnalyzerError)
        throw new PuzzleError('invalid_analyzer_output', { cause: error });
      throw error;
    }
    if (signal.aborted) throw new PuzzleError('analysis_cancelled');
    // Build the response first. A failed explanation must never mark the cycle assisted.
    const hintLevel =
      attempt?.hintLevel ?? (await database(this.repository.recordHint(input, level, signal)));
    return { ...content, hintLevel };
  }

  async queue(id: string, limit: number, cursor?: QueueCursor) {
    const learner = await this.requireLearner(id);
    return database(this.repository.queue(learner, this.clock.now(), limit, cursor));
  }

  async progress(id: string) {
    const learner = await this.requireLearner(id);
    return database(this.repository.progress(learner, this.clock.now()));
  }

  async history(id: string, limit: number, cursor?: HistoryCursor) {
    await this.requireLearner(id);
    return database(this.repository.history(id, limit, cursor));
  }
}
