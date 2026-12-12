import { Injectable } from '@nestjs/common';
import {
  AnalyzerError,
  type AnalyzerErrorCode,
  readEvaluation,
  readTraining,
} from '../analysis/analysis-contract.js';
import { AnalysisSlots } from '../analysis/analysis-slots.js';
import { PythonAnalyzer } from '../analysis/python-analyzer.js';
import { puzzleVersion, readLegality } from './puzzle-contract.js';
import { PuzzlesRepository } from './puzzles.repository.js';

export type PuzzleErrorCode =
  | Exclude<AnalyzerErrorCode, 'invalid_pgn'>
  | 'analysis_not_found'
  | 'analysis_not_completed'
  | 'generation_not_found'
  | 'retry_not_available'
  | 'puzzle_not_found'
  | 'review_only'
  | 'analysis_capacity_reached'
  | 'database_error'
  | 'illegal_move';

export class PuzzleError extends Error {
  constructor(
    readonly code: PuzzleErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = 'PuzzleError';
  }
}

async function database<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    throw new PuzzleError('database_error', { cause: error });
  }
}

function failureCode(error: unknown): PuzzleErrorCode {
  if (error instanceof PuzzleError) return error.code;
  if (error instanceof AnalyzerError) {
    return error.code === 'invalid_pgn' ? 'invalid_analyzer_output' : error.code;
  }
  return 'analyzer_failed';
}

@Injectable()
export class PuzzlesService {
  constructor(
    private readonly puzzles: PuzzlesRepository,
    private readonly analyzer: PythonAnalyzer,
    private readonly slots: AnalysisSlots,
  ) {}

  list(limit: number, cursor?: string, gameId?: string, username?: string, reviewOnly = false) {
    return database(this.puzzles.list(limit, cursor, gameId, username, reviewOnly));
  }

  async details(id: string) {
    const puzzle = await database(this.puzzles.details(id));
    if (!puzzle) throw new PuzzleError('puzzle_not_found');
    return puzzle;
  }

  async review(id: string) {
    const row = await database(this.puzzles.review(id));
    if (!row) throw new PuzzleError('puzzle_not_found');
    const { training, playedMove, bestMove, bestEvaluation, playedEvaluation, principalVariation } =
      row.mistake;
    try {
      const saved = training === null ? [] : readTraining(training, playedMove).lines;
      return {
        playedMove,
        evaluationQuality: 'unverified' as const,
        lines: saved.length
          ? saved
          : [
              {
                move: bestMove,
                evaluation: readEvaluation(bestEvaluation),
                variation: principalVariation,
              },
              {
                move: playedMove,
                evaluation: readEvaluation(playedEvaluation),
                variation: [playedMove],
              },
            ],
      };
    } catch (error) {
      throw new PuzzleError(failureCode(error));
    }
  }

  async check(id: string, move: string, signal: AbortSignal) {
    const puzzle = await database(this.puzzles.solution(id));
    if (!puzzle) throw new PuzzleError('puzzle_not_found');
    if (puzzle.status === 'REVIEW') throw new PuzzleError('review_only');
    const releaseSlot = this.acquire();
    try {
      const legal = readLegality(
        await this.analyzer.puzzle(
          {
            operation: 'check_move',
            version: puzzleVersion,
            fen: puzzle.initialFen,
            color: puzzle.color.toLowerCase(),
            move,
          },
          signal,
        ),
      );
      if (!legal) throw new PuzzleError('illegal_move');
      const training =
        puzzle.mistake.training === null
          ? null
          : readTraining(puzzle.mistake.training, puzzle.playedMove);
      const accepted = training ? training.accepted_moves.includes(move) : move === puzzle.solution;
      const assessed =
        move === puzzle.playedMove || training?.lines.some((line) => line.move === move);
      return {
        correct: accepted,
        outcome: accepted ? 'correct' : assessed ? 'incorrect' : 'unrated',
      };
    } catch (error) {
      throw new PuzzleError(failureCode(error));
    } finally {
      releaseSlot();
    }
  }

  private acquire(): () => void {
    const release = this.slots.acquire();
    if (!release) throw new PuzzleError('analysis_capacity_reached');
    return release;
  }
}
