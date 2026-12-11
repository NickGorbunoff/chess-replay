import { Injectable } from '@nestjs/common';
import {
  AnalyzerError,
  contractVersion,
  readSettings,
  readTraining,
} from '../analysis/analysis-contract.js';
import { PythonAnalyzer } from '../analysis/python-analyzer.js';
import { PuzzlesRepository } from '../puzzles/puzzles.repository.js';
import { puzzleVersion, readLegality } from '../puzzles/puzzle-contract.js';
import { ExecutionError } from './job.js';
import type { OperationsRepository } from './operations.repository.js';
import { ResultsRepository } from './results.repository.js';

type Claimed = NonNullable<Awaited<ReturnType<OperationsRepository['claim']>>>;

@Injectable()
export class OperationExecutor {
  constructor(
    private readonly analyzer: PythonAnalyzer,
    private readonly puzzles: PuzzlesRepository,
    private readonly results: ResultsRepository,
  ) {}

  async analyze(row: Claimed, signal: AbortSignal) {
    if (
      row.analysis.contractVersion !== contractVersion ||
      row.revision !== this.analyzer.config.revision
    ) {
      throw new ExecutionError('invalid_configuration');
    }
    let settings;
    try {
      settings = readSettings(row.analysis.settings, false);
    } catch (error) {
      throw new ExecutionError('invalid_configuration', { cause: error });
    }
    const start = performance.now();
    const target = await this.analyzer.prepare().catch((error: unknown) => {
      throw new AnalyzerError('analyzer_unavailable', { cause: error });
    });
    signal.throwIfAborted();
    const scope =
      row.analysis.scope === 'WHITE' ? 'white' : row.analysis.scope === 'BLACK' ? 'black' : 'both';
    const result = await this.analyzer.run(target, row.analysis.game.pgn, scope, settings, signal);
    signal.throwIfAborted();
    return this.results.completeAnalysis(
      row,
      result,
      Math.round(performance.now() - start),
      target.identity,
    );
  }

  async generate(row: Claimed, signal: AbortSignal) {
    const eligible = await this.puzzles.countCandidates(row.analysisId, row.afterPly);
    const total = row.limit ? Math.min(eligible, row.limit) : eligible;
    if (!(await this.results.generationTotal(row.id, row.owner, total))) return false;
    let last = row.lastPly;
    let remaining = row.limit
      ? Math.min(row.limit, eligible) -
        (eligible - (await this.puzzles.countCandidates(row.analysisId, last)))
      : eligible;
    while (remaining > 0) {
      signal.throwIfAborted();
      const batchSize = Math.min(remaining, 10);
      const candidates = (await this.puzzles.candidates(row.analysisId, last, batchSize)).slice(
        0,
        batchSize,
      );
      if (!candidates.length) break;
      for (const candidate of candidates) {
        signal.throwIfAborted();
        const decision = await this.evaluate(candidate, signal);
        signal.throwIfAborted();
        if (!(await this.results.generationItem(row.id, row.owner, candidate, decision)))
          return false;
        last = candidate.ply;
        remaining--;
      }
    }
    return this.results.completeGeneration(row.id, row.owner, total < eligible ? last : null);
  }

  private async evaluate(
    candidate: Awaited<ReturnType<PuzzlesRepository['candidates']>>[number],
    signal: AbortSignal,
  ) {
    let assessment;
    try {
      assessment =
        candidate.training === null ? null : readTraining(candidate.training, candidate.playedMove);
    } catch (error) {
      if (error instanceof AnalyzerError && error.code === 'invalid_analyzer_output') {
        return { outcome: 'FAILED', reason: 'invalid_saved_assessment' } as const;
      }
      throw error;
    }
    const answer = assessment?.lines.find((line) => assessment.accepted_moves.includes(line.move));
    // Legacy and ambiguous positions still produce ungraded review exercises.
    for (const move of assessment?.accepted_moves ?? []) {
      const legal = readLegality(
        await this.analyzer.puzzle(
          {
            operation: 'check_move',
            version: puzzleVersion,
            fen: candidate.fen,
            color: candidate.color.toLowerCase(),
            move,
          },
          signal,
        ),
      );
      if (!legal) return { outcome: 'REJECTED', reason: 'illegal_saved_answer' } as const;
    }
    return { outcome: 'materialize', ...(answer && { answer }) } as const;
  }
}
