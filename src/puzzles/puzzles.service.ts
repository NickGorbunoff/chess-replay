import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { AnalyzerError, type AnalyzerErrorCode } from '../analysis/analysis-contract.js';
import { AnalysisSlots } from '../analysis/analysis-slots.js';
import { PythonAnalyzer } from '../analysis/python-analyzer.js';
import { puzzleVersion, readLegality, readValidation, searchSettings, type PuzzleThresholds } from './puzzle-contract.js';
import { PuzzlesRepository } from './puzzles.repository.js';

interface Progress {
  createdCount: number;
  existingCount: number;
  rejectedCount: number;
  puzzleIds: string[];
  rejections: { ply: number; reason: string }[];
  nextAfterPly: number | null;
}

type PuzzleErrorCode = Exclude<AnalyzerErrorCode, 'invalid_pgn'> | 'analysis_not_found' |
  'analysis_not_completed' | 'puzzle_not_found' | 'puzzle_generation_running' |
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

  async generate(id: string, limit: number, afterPly: number, thresholds: PuzzleThresholds, cancellation: AbortSignal) {
    const analysis = await database(this.puzzles.analysisStatus(id));
    if (!analysis) throw new PuzzleError('analysis_not_found');
    if (analysis.status !== 'COMPLETED') throw new PuzzleError('analysis_not_completed');

    const progress: Progress = {
      createdCount: 0, existingCount: 0, rejectedCount: 0,
      puzzleIds: [], rejections: [], nextAfterPly: null,
    };
    const deadline = AbortSignal.timeout(this.analyzer.config.timeoutMs);
    const signal = AbortSignal.any([cancellation, deadline]);
    const assertActive = () => {
      if (cancellation.aborted) throw new PuzzleError('analysis_cancelled');
      if (deadline.aborted) throw new PuzzleError('analyzer_timeout');
    };

    try {
      const candidates = await database(this.puzzles.candidates(id, afterPly, limit));
      if (!candidates.length) return progress;
      assertActive();
      const target = await this.analyzer.prepare();
      const settings = { version: puzzleVersion, ...thresholds, search: searchSettings };
      const fingerprint = createHash('sha256')
        .update(JSON.stringify([this.analyzer.config.revision, target.identity, settings]))
        .digest('hex');

      for (const candidate of candidates.slice(0, limit)) {
        assertActive();
        const reuse = (row: Awaited<ReturnType<PuzzlesRepository['findOutcome']>>) => {
          if (row?.status === 'READY') {
            progress.existingCount++;
            progress.puzzleIds.push(row.id);
            return true;
          }
          if (row?.status === 'REJECTED' && row.rejectionReason) {
            progress.rejectedCount++;
            progress.rejections.push({ ply: candidate.ply, reason: row.rejectionReason });
            return true;
          }
          return false;
        };

        const existing = await database(this.puzzles.findOutcome(candidate.id, fingerprint));
        if (reuse(existing)) continue;
        if (existing && existing.leaseUntil.getTime() > Date.now()) {
          throw new PuzzleError('puzzle_generation_running');
        }

        const releaseSlot = this.acquire();
        try {
          const claim = await database(this.puzzles.claim(
            candidate, fingerprint, settings, this.analyzer.config.timeoutMs + 30_000,
          ));
          if (!claim) {
            if (reuse(await database(this.puzzles.findOutcome(candidate.id, fingerprint)))) continue;
            throw new PuzzleError('puzzle_generation_running');
          }

          try {
            assertActive();
            const result = readValidation(await this.analyzer.puzzle({
              operation: 'validate_puzzle', version: puzzleVersion, fen: candidate.fen,
              color: candidate.color.toLowerCase(), played_move: candidate.playedMove,
              recommended_move: candidate.bestMove, settings: searchSettings, ...thresholds,
            }, signal, target), candidate.bestMove);
            assertActive();
            if (!await database(this.puzzles.finish(claim.id, claim.attemptId, result))) {
              throw new PuzzleError('puzzle_generation_running');
            }
            if (result.kind === 'accepted') {
              progress.createdCount++;
              progress.puzzleIds.push(claim.id);
            } else {
              progress.rejectedCount++;
              progress.rejections.push({ ply: candidate.ply, reason: result.reason });
            }
          } catch (error) {
            await database(this.puzzles.release(claim.id, claim.attemptId));
            throw error;
          }
        } finally {
          releaseSlot();
        }
      }
      if (candidates.length > limit) progress.nextAfterPly = candidates[limit - 1]?.ply ?? null;
      return progress;
    } catch (error) {
      const code = failureCode(error);
      throw new PuzzleError(
        code === 'analysis_cancelled' && deadline.aborted && !cancellation.aborted ? 'analyzer_timeout' : code,
        progress,
      );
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

  async check(id: string, move: string, signal: AbortSignal) {
    const puzzle = await database(this.puzzles.solution(id));
    if (!puzzle?.solution) throw new PuzzleError('puzzle_not_found');
    const releaseSlot = this.acquire();
    try {
      const legal = readLegality(await this.analyzer.puzzle({
        operation: 'check_move', version: puzzleVersion,
        fen: puzzle.initialFen, color: puzzle.color.toLowerCase(), move,
      }, signal));
      if (!legal) throw new PuzzleError('illegal_move');
      return { correct: move === puzzle.solution };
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
