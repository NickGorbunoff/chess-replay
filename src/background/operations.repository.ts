import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import type { BackgroundOperation, OperationKind, Prisma } from '../generated/prisma/client.js';
import { canRetry, type Delivery } from './job.js';

const pending = ['QUEUED', 'RETRYING'] satisfies BackgroundOperation['status'][];
const execution = {
  analysis: { include: { game: { select: { pgn: true } } } },
} satisfies Prisma.BackgroundOperationInclude;
const generation = {
  items: { orderBy: { ply: 'asc' } },
} satisfies Prisma.BackgroundOperationInclude;
type Generation = Prisma.BackgroundOperationGetPayload<{ include: typeof generation }>;

export function generationStatus({ items, ...record }: Generation) {
  const rejections = items.flatMap((item) =>
    item.outcome === 'REJECTED' ? [{ ply: item.ply, reason: item.reason }] : [],
  );
  return {
    id: record.id,
    analysisId: record.analysisId,
    status: record.status,
    afterPly: record.afterPly,
    limit: record.limit,
    attempts: record.attempts,
    createdAt: record.createdAt,
    startedAt: record.startedAt,
    completedAt: record.completedAt,
    failureCode: record.failureCode,
    totalCount: record.totalCount,
    nextAfterPly: record.nextAfterPly,
    retryable: record.status === 'FAILED' && canRetry(record.failureCode),
    processedCount: items.length,
    rejectedCount: rejections.length,
    rejections,
    createdCount: items.filter((item) => item.outcome === 'CREATED').length,
    existingCount: items.filter((item) => item.outcome === 'EXISTING').length,
    reviewCount: items.filter((item) => item.review).length,
    failedCount: items.filter((item) => item.outcome === 'FAILED').length,
    puzzleIds: items.flatMap((item) => (item.puzzleId ? [item.puzzleId] : [])),
  };
}

@Injectable()
export class OperationsRepository {
  constructor(private readonly database: DatabaseService) {}

  async registerGeneration(analysisId: string, limit: number, afterPly: number) {
    const registration = await this.database.client.$transaction(async (tx) => {
      const analysis = await tx.analysis.findUnique({
        where: { id: analysisId },
        select: { status: true },
      });
      if (!analysis) return { error: 'analysis_not_found' } as const;
      if (analysis.status !== 'COMPLETED') return { error: 'analysis_not_completed' } as const;
      const key = { analysisId, kind: 'GENERATION' as const, afterPly, limit };
      const { count } = await tx.backgroundOperation.createMany({
        data: { ...key, revision: 'training-exercise-v1', lastPly: afterPly },
        skipDuplicates: true,
      });
      if (!count) return { key };
      const row = await tx.backgroundOperation.findUniqueOrThrow({
        where: { analysisId_kind_afterPly_limit: key },
        include: generation,
      });
      return { operation: generationStatus(row) } as const;
    });
    if (!registration.key) return registration;
    const row = await this.readGenerationSnapshot((tx) =>
      tx.backgroundOperation.findUniqueOrThrow({
        where: { analysisId_kind_afterPly_limit: registration.key },
        include: generation,
      }),
    );
    return { operation: generationStatus(row) };
  }

  async generation(id: string) {
    const row = await this.readGenerationSnapshot((tx) =>
      tx.backgroundOperation.findUnique({
        where: { id, kind: 'GENERATION' },
        include: generation,
      }),
    );
    return row && generationStatus(row);
  }

  async generations(analysisId: string) {
    const rows = await this.readGenerationSnapshot(async (tx) => {
      const recent = await tx.backgroundOperation.findMany({
        where: { analysisId, kind: 'GENERATION' },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: generation,
        take: 20,
      });
      if (recent.length < 20 || recent.some(({ limit, afterPly }) => limit === 0 && afterPly === 0))
        return recent;
      const full = await tx.backgroundOperation.findUnique({
        where: {
          analysisId_kind_afterPly_limit: { analysisId, kind: 'GENERATION', limit: 0, afterPly: 0 },
        },
        include: generation,
      });
      return full ? [...recent.slice(0, 19), full] : recent;
    });
    return rows.map(generationStatus);
  }

  private readGenerationSnapshot<T>(read: (tx: Prisma.TransactionClient) => Promise<T>) {
    return this.database.client.$transaction(read, { isolationLevel: 'RepeatableRead' });
  }

  async retry(id: string, kind: OperationKind) {
    return this.database.client.$transaction(async (tx) => {
      const where = kind === 'ANALYSIS' ? { analysisId: id, kind } : { id, kind };
      const row = await tx.backgroundOperation.findFirst({ where });
      if (!row) return 'missing';
      if (row.status !== 'FAILED' || !canRetry(row.failureCode)) return 'conflict';
      const { count } = await tx.backgroundOperation.updateMany({
        where: { id: row.id, status: 'FAILED', delivery: row.delivery },
        data: {
          status: 'QUEUED',
          attempts: 0,
          dispatchAt: new Date(),
          completedAt: null,
          failureCode: null,
        },
      });
      if (!count) return 'conflict';
      if (kind === 'ANALYSIS') {
        await tx.analysis.update({
          where: { id: row.analysisId },
          data: {
            status: 'RUNNING',
            failureCode: null,
            completedAt: null,
            durationMs: null,
          },
        });
      }
      return 'accepted';
    });
  }

  ready(now: Date) {
    return this.database.client.backgroundOperation.findMany({
      where: { status: { in: pending }, dispatchAt: { lte: now } },
      orderBy: [{ dispatchAt: 'asc' }, { id: 'asc' }],
      take: 25,
      select: { id: true, delivery: true, kind: true, dispatchAt: true },
    });
  }

  async deferDispatch(
    row: Awaited<ReturnType<OperationsRepository['ready']>>[number],
    until: Date,
  ) {
    await this.database.client.backgroundOperation.updateMany({
      where: {
        id: row.id,
        delivery: row.delivery,
        dispatchAt: row.dispatchAt,
        status: { in: pending },
      },
      data: { dispatchAt: until },
    });
  }

  expired(now: Date) {
    return this.database.client.backgroundOperation.findMany({
      where: { status: 'RUNNING', leaseUntil: { lte: now } },
      orderBy: { leaseUntil: 'asc' },
      take: 25,
    });
  }

  claim(kind: OperationKind, payload: Delivery, leaseMs: number) {
    return this.database.client.$transaction(async (tx) => {
      const now = new Date();
      const owner = randomUUID();
      const leaseUntil = new Date(+now + leaseMs);
      const { count } = await tx.backgroundOperation.updateMany({
        where: {
          id: payload.operationId,
          delivery: payload.delivery,
          kind,
          status: { in: pending },
        },
        data: { status: 'RUNNING', owner, leaseUntil, startedAt: now, attempts: { increment: 1 } },
      });
      if (!count) return;
      const row = await tx.backgroundOperation.findUniqueOrThrow({
        where: { id: payload.operationId },
        include: execution,
      });
      if (kind === 'ANALYSIS')
        await tx.analysis.update({
          where: { id: row.analysisId },
          data: { attemptId: owner, startedAt: now, leaseUntil },
        });
      return { ...row, owner };
    });
  }

  async fail(row: BackgroundOperation, code: string, retryAt?: Date) {
    return this.database.client.$transaction(async (tx) => {
      const now = new Date();
      const { count } = await tx.backgroundOperation.updateMany({
        where: { id: row.id, status: 'RUNNING', owner: row.owner, delivery: row.delivery },
        data: {
          status: retryAt ? 'RETRYING' : 'FAILED',
          failureCode: code,
          delivery: { increment: 1 },
          owner: null,
          leaseUntil: null,
          completedAt: retryAt ? null : now,
          dispatchAt: retryAt ?? now,
        },
      });
      if (count && !retryAt && row.kind === 'ANALYSIS')
        await tx.analysis.update({
          where: { id: row.analysisId },
          data: {
            status: 'FAILED',
            failureCode: code,
            completedAt: now,
            durationMs: row.startedAt ? +now - +row.startedAt : null,
          },
        });
      return count > 0;
    });
  }

  // This conditional UPDATE locks the operation until the caller's short write commits.
  async owns(tx: Prisma.TransactionClient, id: string, owner: string) {
    const { count } = await tx.backgroundOperation.updateMany({
      where: { id, owner, status: 'RUNNING', leaseUntil: { gt: new Date() } },
      data: { owner },
    });
    return count > 0;
  }
}
