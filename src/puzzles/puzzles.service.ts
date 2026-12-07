import { Injectable } from '@nestjs/common';
import { AnalyzerError, type AnalyzerErrorCode, readEvaluation, readTraining } from '../analysis/analysis-contract.js';
import { AnalysisSlots } from '../analysis/analysis-slots.js';
import { PythonAnalyzer } from '../analysis/python-analyzer.js';
import { puzzleVersion, readLegality } from './puzzle-contract.js';
import { PuzzlesRepository } from './puzzles.repository.js';

interface Progress {
  createdCount: number;
  existingCount: number;
  reviewCount: number;
  rejectedCount: number;
  puzzleIds: string[];
  rejections: { ply: number; reason: string }[];
  nextAfterPly: number | null;
}

export type PuzzleErrorCode = Exclude<AnalyzerErrorCode, 'invalid_pgn'> | 'analysis_not_found' |
  'analysis_not_completed' | 'puzzle_not_found' | 'review_only' |
  'analysis_capacity_reached' | 'database_error' | 'illegal_move';

export class PuzzleError extends Error {
  constructor(readonly code: PuzzleErrorCode, readonly progress?: Progress) {
    super(code);
    this.name = 'PuzzleError';
  }
}

async function database<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch {
    throw new PuzzleError('database_error');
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

  async generate(id: string, limit: number, afterPly: number, signal: AbortSignal) {
    const analysis = await database(this.puzzles.analysisStatus(id));
    if (!analysis) throw new PuzzleError('analysis_not_found');
    if (analysis.status !== 'COMPLETED') throw new PuzzleError('analysis_not_completed');

    const progress: Progress = {
      createdCount: 0, existingCount: 0, reviewCount: 0,
      rejectedCount: 0, puzzleIds: [], rejections: [], nextAfterPly: null,
    };
    try {
      const candidates = await database(this.puzzles.candidates(id, afterPly, limit));
      for (const candidate of candidates.slice(0, limit)) {
        if (signal.aborted) throw new PuzzleError('analysis_cancelled');
        const assessment = candidate.training === null ? null : readTraining(candidate.training, candidate.playedMove);
        const firstAnswer = assessment?.lines.find((line) => assessment.accepted_moves.includes(line.move));
        const exercise = await database(this.puzzles.materialize(candidate, firstAnswer));
        if (exercise.created) progress.createdCount++;
        else progress.existingCount++;
        if (exercise.status === 'REVIEW') progress.reviewCount++;
        progress.puzzleIds.push(exercise.id);
      }
      if (candidates.length > limit) progress.nextAfterPly = candidates[limit - 1]?.ply ?? null;
      return progress;
    } catch (error) {
      throw new PuzzleError(failureCode(error), progress);
    }
  }

  list(limit: number, cursor?: string, gameId?: string, username?: string) {
    return database(this.puzzles.list(limit, cursor, gameId, username));
  }

  async details(id: string) {
    const puzzle = await database(this.puzzles.details(id));
    if (!puzzle) throw new PuzzleError('puzzle_not_found');
    return puzzle;
  }

  async review(id: string) {
    const row = await database(this.puzzles.review(id));
    if (!row) throw new PuzzleError('puzzle_not_found');
    const { training, playedMove, bestMove, bestEvaluation, playedEvaluation, principalVariation } = row.mistake;
    try {
      const saved = training === null ? [] : readTraining(training, playedMove).lines;
      return {
        playedMove,
        lines: saved.length ? saved : [
          { move: bestMove, evaluation: readEvaluation(bestEvaluation), variation: principalVariation },
          { move: playedMove, evaluation: readEvaluation(playedEvaluation), variation: [playedMove] },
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
      const legal = readLegality(await this.analyzer.puzzle({
        operation: 'check_move', version: puzzleVersion,
        fen: puzzle.initialFen, color: puzzle.color.toLowerCase(), move,
      }, signal));
      if (!legal) throw new PuzzleError('illegal_move');
      const training = puzzle.mistake.training === null ? null : readTraining(puzzle.mistake.training, puzzle.playedMove);
      const accepted = training ? training.accepted_moves.includes(move) : move === puzzle.solution;
      const assessed = move === puzzle.playedMove || training?.lines.some((line) => line.move === move);
      return { correct: accepted, outcome: accepted ? 'correct' : assessed ? 'incorrect' : 'unrated' };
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
