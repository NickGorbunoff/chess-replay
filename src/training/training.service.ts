import { Injectable } from '@nestjs/common';
import { PuzzlesService } from '../puzzles/puzzles.service.js';
import { reviewStatus } from './schedule.js';
import { TrainingClock } from './training-clock.js';
import { TrainingError } from './training-error.js';
import { type HistoryCursor, type QueueCursor, type Submission, TrainingRepository } from './training.repository.js';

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
    if (!await database(this.repository.puzzleEligible(learner.username, input.puzzleId))) {
      throw new TrainingError('puzzle_not_found');
    }
    const current = await database(this.repository.currentReview(input.learnerId, input.puzzleId));
    const status = reviewStatus(current, this.clock.now());
    if ((current?.cycleId ?? null) !== input.cycleId || status === 'scheduled' || status === 'mastered') {
      // A retry can arrive while the first request is committing between these reads.
      const replay = await database(this.repository.savedAttempt(input));
      if (replay) return replay;
      throw new TrainingError((current?.cycleId ?? null) !== input.cycleId ? 'stale_cycle' : 'review_not_due');
    }
    const checked = await this.puzzles.check(input.puzzleId, input.move, signal);
    const outcome = checked.outcome === 'correct' ? 'CORRECT' : checked.outcome === 'incorrect' ? 'INCORRECT' : 'UNRATED';
    return database(this.repository.record(input, outcome));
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
