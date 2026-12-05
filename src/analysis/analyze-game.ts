import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { GamesRepository } from '../games/games.repository.js';
import {
  AnalyzerError, type AnalyzerErrorCode, type AnalysisScope, type AnalysisSettings, contractVersion,
} from './analysis-contract.js';
import { AnalysisRepository } from './analysis.repository.js';
import { AnalysisSlots } from './analysis-slots.js';
import { PythonAnalyzer } from './python-analyzer.js';

type AnalysisErrorCode = AnalyzerErrorCode | 'game_not_found' | 'analysis_not_found' |
  'analysis_running' | 'analysis_capacity_reached' | 'database_error';

export class AnalysisError extends Error {
  constructor(readonly code: AnalysisErrorCode, readonly analysisId?: string) {
    super(code);
    this.name = 'AnalysisError';
  }
}

async function database<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch {
    throw new AnalysisError('database_error');
  }
}

@Injectable()
export class AnalyzeGame {
  constructor(
    private readonly games: GamesRepository,
    private readonly analyses: AnalysisRepository,
    private readonly analyzer: PythonAnalyzer,
    private readonly slots: AnalysisSlots,
  ) {}

  async execute(gameId: string, scope: AnalysisScope, settings: AnalysisSettings, signal: AbortSignal) {
    const game = await database(this.games.findById(gameId));
    if (!game) throw new AnalysisError('game_not_found');

    const target = await this.analyzer.prepare();
    const fingerprint = createHash('sha256')
      .update(JSON.stringify([contractVersion, this.analyzer.config.revision, target.identity, settings]))
      .digest('hex');
    const existing = await database(this.analyses.findEquivalent(gameId, scope, fingerprint));
    if (existing?.status === 'COMPLETED') return this.completed(existing, true);
    if (existing?.status === 'RUNNING' && existing.leaseUntil.getTime() > Date.now()) {
      throw new AnalysisError('analysis_running', existing.id);
    }
    if (signal.aborted) throw new AnalysisError('analysis_cancelled');
    const release = this.slots.acquire();
    if (!release) throw new AnalysisError('analysis_capacity_reached');
    try {
      const claim = await database(this.analyses.claim(
        gameId, scope, fingerprint, settings, this.analyzer.config.timeoutMs + 30_000,
      ));
      if (claim.kind === 'existing') {
        if (claim.row.status === 'COMPLETED') return this.completed(claim.row, true);
        throw new AnalysisError('analysis_running', claim.row.id);
      }

      const { id, attemptId } = claim;
      const start = performance.now();
      try {
        const result = await this.analyzer.run(target, game.pgn, scope, settings, signal);
        if (signal.aborted) throw new AnalyzerError('analysis_cancelled');
        const durationMs = Math.round(performance.now() - start);
        if (!await database(this.analyses.complete(id, attemptId, result, durationMs))) {
          throw new AnalysisError('analysis_running', id);
        }
        return this.completed({ id, durationMs, mistakeCount: result.mistakes.length }, false);
      } catch (error) {
        if (error instanceof AnalysisError && error.code === 'analysis_running') throw error;
        const code = error instanceof AnalyzerError ? error.code : 'database_error';
        try {
          const saved = await this.analyses.fail(id, attemptId, code, Math.round(performance.now() - start));
          if (!saved) throw new AnalysisError('analysis_running', id);
        } catch (failure) {
          if (failure instanceof AnalysisError) throw failure;
          // If the database is unavailable, the lease makes the row retryable later.
          throw new AnalysisError('database_error', id);
        }
        throw new AnalysisError(code, id);
      }
    } finally {
      release();
    }
  }

  async list(gameId: string) {
    if (!await database(this.games.exists(gameId))) throw new AnalysisError('game_not_found');
    return database(this.analyses.list(gameId));
  }

  async details(id: string) {
    const result = await database(this.analyses.details(id));
    if (!result) throw new AnalysisError('analysis_not_found');
    return result;
  }

  private completed(summary: { id: string; durationMs: number | null; mistakeCount: number }, reused: boolean) {
    const { id, durationMs, mistakeCount } = summary;
    return { id, status: 'COMPLETED', durationMs, mistakeCount, reused };
  }
}
