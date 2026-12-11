import { Injectable } from '@nestjs/common';
import type { AnalyzerResult, TrainingLine } from '../analysis/analysis-contract.js';
import { AnalysisRepository } from '../analysis/analysis.repository.js';
import { DatabaseService } from '../database/database.service.js';
import { PuzzlesRepository } from '../puzzles/puzzles.repository.js';
import { OperationsRepository } from './operations.repository.js';

type Candidate = Awaited<ReturnType<PuzzlesRepository['candidates']>>[number];

type Decision =
  | { outcome: 'materialize'; answer?: TrainingLine }
  | { outcome: 'REJECTED' | 'FAILED'; reason: string };

@Injectable()
export class ResultsRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly operations: OperationsRepository,
    private readonly analyses: AnalysisRepository,
    private readonly puzzles: PuzzlesRepository,
  ) {}

  completeAnalysis(
    row: NonNullable<Awaited<ReturnType<OperationsRepository['claim']>>>,
    result: AnalyzerResult,
    durationMs: number,
    identity: string,
  ) {
    return this.database.client.$transaction(async (tx) => {
      if (!(await this.operations.owns(tx, row.id, row.owner))) return false;
      if (
        !(await this.analyses.complete(tx, row.analysisId, row.owner, result, durationMs, identity))
      ) {
        throw new Error('Analysis ownership changed');
      }
      await tx.backgroundOperation.update({
        where: { id: row.id },
        data: {
          status: 'COMPLETED',
          owner: null,
          leaseUntil: null,
          failureCode: null,
          completedAt: new Date(),
        },
      });
      return true;
    });
  }

  async generationTotal(id: string, owner: string, totalCount: number) {
    const { count } = await this.database.client.backgroundOperation.updateMany({
      where: { id, owner, status: 'RUNNING', leaseUntil: { gt: new Date() } },
      data: { totalCount },
    });
    return count > 0;
  }

  generationItem(id: string, owner: string, candidate: Candidate, decision: Decision) {
    return this.database.client.$transaction(async (tx) => {
      if (!(await this.operations.owns(tx, id, owner))) return false;
      const key = { operationId: id, ply: candidate.ply };
      if (decision.outcome === 'materialize') {
        const puzzle = await this.puzzles.materialize(tx, candidate, decision.answer);
        await tx.generationItem.create({
          data: {
            ...key,
            puzzleId: puzzle.id,
            review: puzzle.status === 'REVIEW',
            outcome: puzzle.created ? 'CREATED' : 'EXISTING',
          },
        });
      } else {
        await tx.generationItem.create({ data: { ...key, ...decision } });
      }
      await tx.backgroundOperation.update({ where: { id }, data: { lastPly: candidate.ply } });
      return true;
    });
  }

  async completeGeneration(id: string, owner: string, nextAfterPly: number | null) {
    const { count } = await this.database.client.backgroundOperation.updateMany({
      where: { id, owner, status: 'RUNNING', leaseUntil: { gt: new Date() } },
      data: {
        status: 'COMPLETED',
        owner: null,
        leaseUntil: null,
        failureCode: null,
        completedAt: new Date(),
        nextAfterPly,
      },
    });
    return count > 0;
  }
}
