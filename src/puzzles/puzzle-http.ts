import { HttpException } from '@nestjs/common';
import { PuzzleError } from './puzzles.service.js';

const errors: Record<PuzzleError['code'], [number, string]> = {
  analysis_not_found: [404, 'Analysis not found'],
  analysis_not_completed: [409, 'Analysis has not completed'],
  generation_not_found: [404, 'Puzzle generation operation not found'],
  retry_not_available: [409, 'Puzzle generation cannot be retried'],
  puzzle_not_found: [404, 'Puzzle not found'],
  review_only: [409, 'This exercise is for review'],
  analysis_capacity_reached: [429, 'All local analysis slots are in use'],
  illegal_move: [422, 'The move is illegal in this position'],
  database_error: [503, 'Could not access or save puzzle data'],
  analyzer_unavailable: [503, 'The local analyzer is unavailable'],
  analyzer_timeout: [504, 'Puzzle validation exceeded its time limit'],
  analyzer_failed: [502, 'The local analyzer failed'],
  invalid_analyzer_output: [502, 'The local analyzer returned invalid output'],
  analyzer_output_limit: [502, 'The local analyzer exceeded an output limit'],
  analyzer_input_limit: [422, 'The local analyzer input exceeded its size limit'],
  analysis_cancelled: [503, 'Puzzle validation was cancelled'],
};

export async function respond<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    if (!(error instanceof PuzzleError)) throw error;
    const [status, message] = errors[error.code];
    throw new HttpException({ code: error.code, message }, status);
  }
}
