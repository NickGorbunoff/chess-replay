import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { exerciseFingerprint } from '../puzzles/puzzles.repository.js';
import { type Outcome, reviewStatus, schedule } from './schedule.js';
import { TrainingClock } from './training-clock.js';
import { TrainingError } from './training-error.js';

export interface Submission {
  learnerId: string;
  puzzleId: string;
  idempotencyKey: string;
  cycleId: string | null;
  move: string;
}

export interface QueueCursor {
  order: number;
  dueAt: Date;
  id: string;
}

export interface HistoryCursor {
  attemptedAt: Date;
  id: string;
}

interface QueueRow {
  id: string;
  initialFen: string;
  color: 'WHITE' | 'BLACK';
  gameId: string;
  moveNumber: number;
  cycleId: string | null;
  stage: number;
  nextReviewAt: Date | null;
  order: number;
  dueAt: Date;
}

const learnerFields = { id: true, username: true } satisfies Prisma.LearnerSelect;
const attemptFields = {
  id: true, puzzleId: true, move: true, outcome: true, attemptedAt: true, requestCycleId: true,
  stageAfter: true, cycleAfter: true, nextReviewAfter: true,
} satisfies Prisma.PuzzleAttemptSelect;

function eligible(username: string) {
  return Prisma.sql`SELECT p.id, p."initialFen", p.color, a."gameId", m."moveNumber"
    FROM "Puzzle" p
    JOIN "Mistake" m ON m.id = p."mistakeId"
    JOIN "Analysis" a ON a.id = m."analysisId"
    JOIN "Game" g ON g.id = a."gameId"
    WHERE p.status = 'READY' AND p.fingerprint = ${exerciseFingerprint}
      AND ((p.color = 'WHITE' AND g."whiteUsername" = ${username})
        OR (p.color = 'BLACK' AND g."blackUsername" = ${username}))`;
}

function response(attempt: Prisma.PuzzleAttemptGetPayload<{ select: typeof attemptFields }>, submission: Submission) {
  if (attempt.puzzleId !== submission.puzzleId || attempt.move !== submission.move ||
      attempt.requestCycleId !== submission.cycleId) throw new TrainingError('idempotency_conflict');
  return {
    id: attempt.id, correct: attempt.outcome === 'CORRECT', outcome: attempt.outcome,
    attemptedAt: attempt.attemptedAt, stage: attempt.stageAfter, cycleId: attempt.cycleAfter,
    nextReviewAt: attempt.nextReviewAfter,
    status: reviewStatus({
      stage: attempt.stageAfter, nextReviewAt: attempt.nextReviewAfter, lastReviewedAt: null,
    }, attempt.attemptedAt),
  };
}

@Injectable()
export class TrainingRepository {
  constructor(private readonly database: DatabaseService, private readonly clock: TrainingClock) {}

  async learnerFor(browserId: string, username: string) {
    const [created] = await this.database.client.learner.createManyAndReturn({
      data: { browserId, username }, skipDuplicates: true, select: learnerFields,
    });
    return created ?? this.database.client.learner.findUniqueOrThrow({
      where: { browserId_username: { browserId, username } }, select: learnerFields,
    });
  }

  learner(id: string) {
    return this.database.client.learner.findUnique({ where: { id }, select: learnerFields });
  }

  async puzzleEligible(username: string, puzzleId: string) {
    const [row] = await this.database.client.$queryRaw<{ id: string }[]>`
      SELECT id FROM (${eligible(username)}) p WHERE id = ${puzzleId}::uuid`;
    return Boolean(row);
  }

  currentReview(learnerId: string, puzzleId: string) {
    return this.database.client.puzzleReview.findUnique({ where: { learnerId_puzzleId: { learnerId, puzzleId } } });
  }

  async savedAttempt(submission: Submission) {
    const { learnerId, idempotencyKey } = submission;
    const row = await this.database.client.puzzleAttempt.findUnique({
      where: { learnerId_idempotencyKey: { learnerId, idempotencyKey } }, select: attemptFields,
    });
    return row && response(row, submission);
  }

  record(submission: Submission, outcome: Outcome) {
    const { learnerId, puzzleId, idempotencyKey, cycleId: requestCycleId, move } = submission;
    return this.database.client.$transaction(async (tx) => {
      // A learner row also exists before the first review. Serializing here covers that insert race.
      const [learner] = await tx.$queryRaw<{ username: string }[]>`
        SELECT username FROM "Learner" WHERE id = ${learnerId}::uuid FOR UPDATE`;
      if (!learner) throw new TrainingError('learner_not_found');
      const prior = await tx.puzzleAttempt.findUnique({
        where: { learnerId_idempotencyKey: { learnerId, idempotencyKey } }, select: attemptFields,
      });
      if (prior) return response(prior, submission);

      const [puzzle] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM (${eligible(learner.username)}) p WHERE id = ${puzzleId}::uuid`;
      if (!puzzle) throw new TrainingError('puzzle_not_found');
      const key = { learnerId, puzzleId };
      const where = { learnerId_puzzleId: key };
      const current = await tx.puzzleReview.findUnique({ where });
      if ((current?.cycleId ?? null) !== requestCycleId) throw new TrainingError('stale_cycle');
      const attemptedAt = this.clock.now();
      const next = schedule(current, outcome, attemptedAt);
      if (!next) throw new TrainingError('review_not_due');
      const cycleAfter = outcome === 'CORRECT' ? randomUUID() : current?.cycleId ?? randomUUID();
      const attempt = await tx.puzzleAttempt.create({
        data: {
          ...key, idempotencyKey, requestCycleId, move, outcome, attemptedAt,
          stageAfter: next.stage, cycleAfter, nextReviewAfter: next.nextReviewAt,
        },
        select: attemptFields,
      });
      const data = { ...next, cycleId: cycleAfter };
      await tx.puzzleReview.upsert({ where, create: { ...key, ...data }, update: data });
      return response(attempt, submission);
    }, { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted });
  }

  async queue(learner: { id: string; username: string }, now: Date, limit: number, cursor?: QueueCursor) {
    const keyset = cursor
      ? Prisma.sql`WHERE ("order", "dueAt", id) > (${cursor.order}::int, ${cursor.dueAt}::timestamptz, ${cursor.id}::uuid)`
      : Prisma.empty;
    const rows = await this.database.client.$queryRaw<QueueRow[]>`
      WITH queue AS (
        SELECT p.*, r."cycleId", coalesce(r.stage, 0) AS stage, r."nextReviewAt",
          CASE WHEN r.id IS NULL THEN 1 ELSE 0 END AS "order",
          coalesce(r."nextReviewAt", 'epoch'::timestamptz) AS "dueAt"
        FROM (${eligible(learner.username)}) p
        LEFT JOIN "PuzzleReview" r ON r."puzzleId" = p.id AND r."learnerId" = ${learner.id}::uuid
        WHERE r.id IS NULL OR r."nextReviewAt" <= ${now}::timestamptz
      )
      SELECT * FROM queue ${keyset} ORDER BY "order", "dueAt", id LIMIT ${limit + 1}`;
    return rows;
  }

  async progress(learner: { id: string; username: string }, now: Date) {
    const [row] = await this.database.client.$queryRaw<{
      totalPuzzles: number; newPuzzles: number; duePuzzles: number; scheduledPuzzles: number;
      masteredPuzzles: number; totalAttempts: number; correctAttempts: number; incorrectAttempts: number;
    }[]>`
      WITH inventory AS (
        SELECT count(*)::int AS "totalPuzzles",
          count(*) FILTER (WHERE r.id IS NULL)::int AS "newPuzzles",
          count(*) FILTER (WHERE r."nextReviewAt" <= ${now}::timestamptz)::int AS "duePuzzles",
          count(*) FILTER (WHERE r."nextReviewAt" > ${now}::timestamptz)::int AS "scheduledPuzzles",
          count(*) FILTER (WHERE r.stage = 4)::int AS "masteredPuzzles"
        FROM (${eligible(learner.username)}) p
        LEFT JOIN "PuzzleReview" r ON r."puzzleId" = p.id AND r."learnerId" = ${learner.id}::uuid
      ), attempts AS (
        SELECT count(*)::int AS "totalAttempts",
          count(*) FILTER (WHERE outcome = 'CORRECT')::int AS "correctAttempts",
          count(*) FILTER (WHERE outcome = 'INCORRECT')::int AS "incorrectAttempts"
        FROM "PuzzleAttempt" WHERE "learnerId" = ${learner.id}::uuid
      )
      SELECT * FROM inventory CROSS JOIN attempts`;
    const graded = row.correctAttempts + row.incorrectAttempts;
    return { ...row, availablePuzzles: row.newPuzzles + row.duePuzzles,
      accuracy: graded ? row.correctAttempts / graded : null };
  }

  history(learnerId: string, limit: number, cursor?: HistoryCursor) {
    return this.database.client.puzzleAttempt.findMany({
      where: {
        learnerId,
        OR: cursor ? [
          { attemptedAt: { lt: cursor.attemptedAt } },
          { attemptedAt: cursor.attemptedAt, id: { lt: cursor.id } },
        ] : undefined,
      },
      orderBy: [{ attemptedAt: 'desc' }, { id: 'desc' }], take: limit + 1,
      select: {
        id: true, puzzleId: true, move: true, outcome: true, attemptedAt: true,
        stageAfter: true, nextReviewAfter: true,
        puzzle: { select: { color: true, mistake: { select: { ply: true, moveNumber: true, analysis: { select: { gameId: true } } } } } },
      },
    });
  }
}
