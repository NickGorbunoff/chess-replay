import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { readAnalysisConfig } from './analysis-config.js';
import { contractVersion, type AnalysisScope, type AnalysisSettings } from './analysis-contract.js';
import { AnalysisRepository } from './analysis.repository.js';
import { GamesRepository } from '../games/games.repository.js';

type AnalysisErrorCode =
  'game_not_found' | 'analysis_not_found' | 'retry_not_available' | 'database_error';

export class AnalysisError extends Error {
  constructor(
    readonly code: AnalysisErrorCode,
    options?: ErrorOptions,
  ) {
    super(code, options);
    this.name = 'AnalysisError';
  }
}

export async function analysisDatabase<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    throw new AnalysisError('database_error', { cause: error });
  }
}

@Injectable()
export class AnalyzeGame {
  private readonly revision = readAnalysisConfig().revision;

  constructor(
    private readonly games: GamesRepository,
    private readonly analyses: AnalysisRepository,
  ) {}

  async register(gameId: string, scope: AnalysisScope, settings: AnalysisSettings) {
    if (!(await analysisDatabase(this.games.exists(gameId))))
      throw new AnalysisError('game_not_found');
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(['queued-v1', contractVersion, this.revision, settings]))
      .digest('hex');
    return analysisDatabase(
      this.analyses.register(gameId, scope, fingerprint, settings, this.revision),
    );
  }

  async list(gameId: string) {
    if (!(await analysisDatabase(this.games.exists(gameId))))
      throw new AnalysisError('game_not_found');
    return analysisDatabase(this.analyses.list(gameId));
  }

  async details(id: string) {
    const result = await analysisDatabase(this.analyses.details(id));
    if (!result) throw new AnalysisError('analysis_not_found');
    return result;
  }
}
