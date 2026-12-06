import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { Prisma, type AnalysisScope as DbScope } from '../generated/prisma/client.js';
import { type AnalysisScope, type AnalysisSettings, type AnalyzerResult, contractVersion } from './analysis-contract.js';

const scopes: Record<AnalysisScope, DbScope> = { both: 'BOTH', white: 'WHITE', black: 'BLACK' };

const summary = {
  id: true,
  gameId: true,
  scope: true,
  status: true,
  engineVersion: true,
  contractVersion: true,
  settings: true,
  positions: true,
  durationMs: true,
  failureCode: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
  _count: { select: { mistakes: true } },
} satisfies Prisma.AnalysisSelect;

type AnalysisSummary = Prisma.AnalysisGetPayload<{ select: typeof summary }>;

function withMistakeCount<T extends AnalysisSummary>({ _count, ...record }: T) {
  return { ...record, mistakeCount: _count.mistakes };
}

@Injectable()
export class AnalysisRepository {
  constructor(private readonly database: DatabaseService) {}

  async claim(gameId: string, scope: AnalysisScope, fingerprint: string, settings: AnalysisSettings, leaseMs: number) {
    const identity = { gameId, scope: scopes[scope], fingerprint };
    const now = new Date();
    const attemptId = randomUUID();
    const attempt = {
      status: 'RUNNING' as const,
      startedAt: now,
      leaseUntil: new Date(now.getTime() + leaseMs),
      attemptId,
    };
    const [inserted] = await this.database.client.analysis.createManyAndReturn({
      data: { ...identity, ...attempt, settings, contractVersion },
      skipDuplicates: true,
      select: { id: true },
    });
    if (inserted) return { kind: 'claimed' as const, id: inserted.id, attemptId };

    // The failed or expired row is reclaimed only if another request has not already reclaimed it.
    const [reclaimed] = await this.database.client.analysis.updateManyAndReturn({
      where: { ...identity, OR: [{ status: 'FAILED' }, { status: 'RUNNING', leaseUntil: { lte: now } }] },
      data: { ...attempt, engineVersion: null, positions: null, durationMs: null, completedAt: null, failureCode: null },
      select: { id: true },
    });
    if (reclaimed) return { kind: 'claimed' as const, id: reclaimed.id, attemptId };

    const row = await this.findEquivalent(gameId, scope, fingerprint);
    if (!row) throw new Error('Analysis claim could not be read');
    return { kind: 'existing' as const, row };
  }

  async findEquivalent(gameId: string, scope: AnalysisScope, fingerprint: string) {
    const row = await this.database.client.analysis.findUnique({
      where: { gameId_scope_fingerprint: { gameId, scope: scopes[scope], fingerprint } },
      select: { ...summary, leaseUntil: true },
    });
    return row && withMistakeCount(row);
  }

  async complete(id: string, attemptId: string, result: AnalyzerResult, durationMs: number): Promise<boolean> {
    return this.database.client.$transaction(async (transaction) => {
      const { count } = await transaction.analysis.updateMany({
        where: { id, attemptId, status: 'RUNNING' },
        data: {
          status: 'COMPLETED', engineVersion: result.engineVersion, positions: result.positions,
          durationMs, completedAt: new Date(),
        },
      });
      if (!count) return false;

      await transaction.mistake.createMany({
        data: result.mistakes.map((mistake) => ({
          ...mistake,
          training: mistake.training ? {
            accepted_moves: mistake.training.accepted_moves,
            lines: mistake.training.lines.map((line) => ({ ...line })),
          } : Prisma.DbNull,
          analysisId: id,
          color: mistake.color === 'white' ? 'WHITE' : 'BLACK',
        })),
      });
      return true;
    });
  }

  async fail(id: string, attemptId: string, failureCode: string, durationMs: number) {
    const { count } = await this.database.client.analysis.updateMany({
      where: { id, attemptId, status: 'RUNNING' },
      data: { status: 'FAILED', failureCode, durationMs, completedAt: new Date() },
    });
    return count > 0;
  }

  async list(gameId: string) {
    const rows = await this.database.client.analysis.findMany({
      where: { gameId },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      select: summary,
    });
    return rows.map(withMistakeCount);
  }

  async details(id: string) {
    const row = await this.database.client.analysis.findUnique({
      where: { id },
      select: { ...summary, mistakes: { orderBy: { ply: 'asc' }, omit: { analysisId: true, training: true } } },
    });
    return row && withMistakeCount(row);
  }
}
