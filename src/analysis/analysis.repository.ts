import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { canRetry } from '../background/job.js';
import { DatabaseService } from '../database/database.service.js';
import { Prisma, type AnalysisScope as DbScope } from '../generated/prisma/client.js';
import {
  type AnalysisScope,
  type AnalysisSettings,
  type AnalyzerResult,
  type MistakeCandidate,
  type TrainingAssessment,
  contractVersion,
} from './analysis-contract.js';

// Persistence can still write legacy candidates without a saved training assessment.
type PersistableAnalysis = Omit<AnalyzerResult, 'mistakes'> & {
  mistakes: (Omit<MistakeCandidate, 'training'> & { training?: TrainingAssessment })[];
};

const scopes: Record<AnalysisScope, DbScope> = { both: 'BOTH', white: 'WHITE', black: 'BLACK' };

const summary = {
  id: true,
  gameId: true,
  scope: true,
  status: true,
  engineVersion: true,
  engineIdentity: true,
  contractVersion: true,
  settings: true,
  positions: true,
  durationMs: true,
  failureCode: true,
  createdAt: true,
  startedAt: true,
  completedAt: true,
  _count: { select: { mistakes: true } },
  operations: {
    where: { kind: 'ANALYSIS' },
    take: 1,
    select: {
      status: true,
      attempts: true,
      startedAt: true,
      failureCode: true,
    },
  },
} satisfies Prisma.AnalysisSelect;

type AnalysisSummary = Prisma.AnalysisGetPayload<{ select: typeof summary }>;

function withMistakeCount<T extends AnalysisSummary>({
  _count,
  operations: [operation],
  ...record
}: T) {
  return {
    ...record,
    status: operation?.status ?? record.status,
    attempts: operation?.attempts ?? 0,
    startedAt: operation ? operation.startedAt : record.startedAt,
    failureCode: operation ? operation.failureCode : record.failureCode,
    retryable: operation?.status === 'FAILED' && canRetry(operation.failureCode),
    mistakeCount: _count.mistakes,
  };
}

@Injectable()
export class AnalysisRepository {
  constructor(private readonly database: DatabaseService) {}

  async register(
    gameId: string,
    scope: AnalysisScope,
    fingerprint: string,
    settings: AnalysisSettings,
    revision: string,
  ) {
    const registration = await this.database.client.$transaction(async (tx) => {
      const identity = { gameId, scope: scopes[scope], fingerprint };
      if (revision === '0.1.0') {
        const previous = await tx.analysis.findFirst({
          where: {
            gameId,
            scope: identity.scope,
            contractVersion,
            settings: { equals: settings },
            status: 'COMPLETED',
            operations: { none: { kind: 'ANALYSIS' } },
          },
          orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
          select: { id: true },
        });
        if (previous) return { where: { id: previous.id } };
      }
      const now = new Date();
      const [inserted] = await tx.analysis.createManyAndReturn({
        data: {
          ...identity,
          settings,
          contractVersion,
          status: 'RUNNING',
          startedAt: now,
          leaseUntil: now,
          attemptId: randomUUID(),
        },
        skipDuplicates: true,
        select: { id: true },
      });
      if (!inserted) return { where: { gameId_scope_fingerprint: identity } };

      await tx.backgroundOperation.create({
        data: { analysisId: inserted.id, kind: 'ANALYSIS', revision },
      });
      // The worker cannot see a new registration until this transaction commits.
      const row = await tx.analysis.findUniqueOrThrow({
        where: { id: inserted.id },
        select: summary,
      });
      return { created: row };
    });

    if (registration.created) return { ...withMistakeCount(registration.created), reused: false };
    const row = await this.readSnapshot((tx) =>
      tx.analysis.findUniqueOrThrow({ where: registration.where, select: summary }),
    );
    return { ...withMistakeCount(row), reused: true };
  }

  async complete(
    transaction: Prisma.TransactionClient,
    id: string,
    attemptId: string,
    result: PersistableAnalysis,
    durationMs: number,
    engineIdentity: string,
  ): Promise<boolean> {
    const { count } = await transaction.analysis.updateMany({
      where: { id, attemptId, status: 'RUNNING' },
      data: {
        status: 'COMPLETED',
        engineVersion: result.engineVersion,
        engineIdentity,
        positions: result.positions,
        durationMs,
        completedAt: new Date(),
      },
    });
    if (!count) return false;

    await transaction.mistake.createMany({
      data: result.mistakes.map((mistake) => ({
        ...mistake,
        training: mistake.training
          ? {
              accepted_moves: mistake.training.accepted_moves,
              lines: mistake.training.lines.map((line) => ({ ...line })),
            }
          : Prisma.DbNull,
        analysisId: id,
        color: mistake.color === 'white' ? 'WHITE' : 'BLACK',
      })),
    });
    return true;
  }

  async list(gameId: string) {
    const rows = await this.readSnapshot((tx) =>
      tx.analysis.findMany({
        where: { gameId },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        select: summary,
      }),
    );
    return rows.map(withMistakeCount);
  }

  async details(id: string) {
    const row = await this.readSnapshot((tx) =>
      tx.analysis.findUnique({
        where: { id },
        select: {
          ...summary,
          mistakes: { orderBy: { ply: 'asc' }, omit: { analysisId: true, training: true } },
        },
      }),
    );
    return row && withMistakeCount(row);
  }

  private readSnapshot<T>(query: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    // Prisma reads relations separately. Keep the operation, metadata, and mistakes
    // on the same snapshot if the worker commits a result during the read.
    return this.database.client.$transaction(query, {
      isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead,
    });
  }
}
