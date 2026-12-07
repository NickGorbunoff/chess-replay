export type TrainingErrorCode = 'learner_not_found' | 'puzzle_not_found' | 'stale_cycle' |
  'review_not_due' | 'idempotency_conflict' | 'database_error';

export class TrainingError extends Error {
  constructor(readonly code: TrainingErrorCode, options?: ErrorOptions) {
    super(code, options);
    this.name = 'TrainingError';
  }
}
