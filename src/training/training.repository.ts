import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { Prisma } from '../generated/prisma/client.js';
import { exerciseFingerprint } from '../puzzles/puzzles.repository.js';
import {
  type HintLevel,
  type Outcome,
  initialCycleKey,
  reviewStatus,
  schedule,
} from './schedule.js';
import { TrainingClock } from './training-clock.js';
import { TrainingError } from './training-error.js';

export interface ReviewCycle {
  learnerId: string;
  puzzleId: string;
  cycleId: string | null;
}

export interface Submission extends ReviewCycle {
  idempotencyKey: string;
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
  hintLevel: number;
  nextReviewAt: Date | null;
  order: number;
  dueAt: Date;
}

const learnerFields = { id: true, username: true } satisfies Prisma.LearnerSelect;
const attemptFields = {
  id: true,
  puzzleId: true,
  move: true,
  outcome: true,
  attemptedAt: true,
  requestCycleId: true,
  hintLevel: true,
  stageAfter: true,
  cycleAfter: true,
  nextReviewAfter: true,
} satisfies Prisma.PuzzleAttemptSelect;

function eligible(username: string) {
  return Prisma.sql`SELECT p.id
    FROM "Puzzle" p
    JOIN "Mistake" m ON m.id = p."mistakeId"
    JOIN "Analysis" a ON a.id = m."analysisId"
    JOIN "Game" g ON g.id = a."gameId"
    WHERE p.status = 'READY' AND p.fingerprint = ${exerciseFingerprint}
      AND ((p.color = 'WHITE' AND g."whiteUsername" = ${username})
        OR (p.color = 'BLACK' AND g."blackUsername" = ${username}))`;
}

function response(
  attempt: Prisma.PuzzleAttemptGetPayload<{ select: typeof attemptFields }>,
  submission: Submission,
) {
  if (
    attempt.puzzleId !== submission.puzzleId ||
    attempt.move !== submission.move ||
    attempt.requestCycleId !== submission.cycleId
  )
    throw new TrainingError('idempotency_conflict');
  return {
    id: attempt.id,
    correct: attempt.outcome === 'CORRECT',
    outcome: attempt.outcome,
    hintLevel: attempt.hintLevel,
    attemptedAt: attempt.attemptedAt,
    stage: attempt.stageAfter,
    cycleId: attempt.cycleAfter,
    nextReviewAt: attempt.nextReviewAfter,
    status: reviewStatus(
      {
        stage: attempt.stageAfter,
        nextReviewAt: attempt.nextReviewAfter,
        lastReviewedAt: null,
      },
      attempt.attemptedAt,
    ),
  };
}

// A learner exists before the first review. Hint writes and attempts lock the same row.
async function lockLearner(tx: Prisma.TransactionClient, learnerId: string) {
  const [learner] = await tx.$queryRaw<{ username: string }[]>`
    SELECT username FROM "Learner" WHERE id = ${learnerId}::uuid FOR UPDATE`;
  if (!learner) throw new TrainingError('learner_not_found');
  return learner;
}

async function ensureEligible(tx: Prisma.TransactionClient, username: string, puzzleId: string) {
  const [puzzle] = await tx.$queryRaw<{ id: string }[]>`
    SELECT id FROM (${eligible(username)}) p WHERE id = ${puzzleId}::uuid`;
  if (!puzzle) throw new TrainingError('puzzle_not_found');
}

const hintTimestamp = { 1: 'pieceAt', 2: 'moveAt', 3: 'explainedAt' } as const;

@Injectable()
export class TrainingRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly clock: TrainingClock,
  ) {}

  async learnerFor(browserId: string, username: string) {
    const [created] = await this.database.client.learner.createManyAndReturn({
      data: { browserId, username },
      skipDuplicates: true,
      select: learnerFields,
    });
    return (
      created ??
      this.database.client.learner.findUniqueOrThrow({
        where: { browserId_username: { browserId, username } },
        select: learnerFields,
      })
    );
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
    return this.database.client.puzzleReview.findUnique({
      where: { learnerId_puzzleId: { learnerId, puzzleId } },
    });
  }

  async savedAttempt(submission: Submission) {
    const { learnerId, idempotencyKey } = submission;
    const row = await this.database.client.puzzleAttempt.findUnique({
      where: { learnerId_idempotencyKey: { learnerId, idempotencyKey } },
      select: attemptFields,
    });
    return row && response(row, submission);
  }

  record(submission: Submission, outcome: Outcome) {
    const { learnerId, puzzleId, idempotencyKey, cycleId: requestCycleId, move } = submission;
    return this.database.client.$transaction(
      async (tx) => {
        const learner = await lockLearner(tx, learnerId);
        const prior = await tx.puzzleAttempt.findUnique({
          where: { learnerId_idempotencyKey: { learnerId, idempotencyKey } },
          select: attemptFields,
        });
        if (prior) return response(prior, submission);

        await ensureEligible(tx, learner.username, puzzleId);
        const key = { learnerId, puzzleId };
        const where = { learnerId_puzzleId: key };
        const current = await tx.puzzleReview.findUnique({ where });
        if ((current?.cycleId ?? null) !== requestCycleId) throw new TrainingError('stale_cycle');
        const attemptedAt = this.clock.now();
        const usage = await tx.puzzleHint.findUnique({
          where: {
            learnerId_puzzleId_cycleKey: { ...key, cycleKey: requestCycleId ?? initialCycleKey },
          },
        });
        const hintLevel = usage?.highest ?? 0;
        const next = schedule(current, outcome, attemptedAt, hintLevel);
        if (!next) throw new TrainingError('review_not_due');
        const cycleAfter =
          outcome === 'CORRECT' ? randomUUID() : (current?.cycleId ?? randomUUID());
        const attempt = await tx.puzzleAttempt.create({
          data: {
            ...key,
            idempotencyKey,
            requestCycleId,
            move,
            outcome,
            attemptedAt,
            hintLevel,
            stageAfter: next.stage,
            cycleAfter,
            nextReviewAfter: next.nextReviewAt,
          },
          select: attemptFields,
        });
        if (usage && requestCycleId === null && outcome !== 'CORRECT') {
          // A first unsuccessful move allocates the public cycle UUID. Keep its existing hints.
          await tx.puzzleHint.update({
            where: { learnerId_puzzleId_cycleKey: { ...key, cycleKey: initialCycleKey } },
            data: { cycleKey: cycleAfter },
          });
        }
        const data = { ...next, cycleId: cycleAfter };
        await tx.puzzleReview.upsert({ where, create: { ...key, ...data }, update: data });
        return response(attempt, submission);
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.ReadCommitted },
    );
  }

  authorizeExplanation(learnerId: string, puzzleId: string, attemptId: string) {
    return this.database.client.$transaction(async (tx) => {
      const learner = await lockLearner(tx, learnerId);
      await ensureEligible(tx, learner.username, puzzleId);
      const attempt = await tx.puzzleAttempt.findUnique({
        where: { id: attemptId, learnerId, puzzleId, outcome: 'CORRECT' },
        select: { cycleAfter: true, hintLevel: true },
      });
      if (!attempt) throw new TrainingError('attempt_not_found');
      const current = await tx.puzzleReview.findUnique({
        where: { learnerId_puzzleId: { learnerId, puzzleId } },
      });
      if (
        !current ||
        current.cycleId !== attempt.cycleAfter ||
        reviewStatus(current, this.clock.now()) === 'due'
      ) {
        throw new TrainingError('stale_cycle');
      }
      return attempt.hintLevel;
    });
  }

  recordHint({ learnerId, puzzleId, cycleId }: ReviewCycle, level: HintLevel, signal: AbortSignal) {
    const ensureActive = () => {
      if (signal.aborted) throw new TrainingError('hint_cancelled', { cause: signal.reason });
    };
    return this.database.client.$transaction(async (tx) => {
      const learner = await lockLearner(tx, learnerId);
      await ensureEligible(tx, learner.username, puzzleId);
      const key = { learnerId, puzzleId };
      const where = { learnerId_puzzleId: key };
      const current = await tx.puzzleReview.findUnique({ where });
      if ((current?.cycleId ?? null) !== cycleId) throw new TrainingError('stale_cycle');
      const now = this.clock.now();
      const status = reviewStatus(current, now);
      if (status === 'scheduled' || status === 'mastered')
        throw new TrainingError('review_not_due');
      const identity = { ...key, cycleKey: cycleId ?? initialCycleKey };
      const hintWhere = { learnerId_puzzleId_cycleKey: identity };
      const prior = await tx.puzzleHint.findUnique({ where: hintWhere });
      const field = hintTimestamp[level];
      if (prior?.[field]) return prior.highest;
      const highest = Math.max(prior?.highest ?? 0, level);
      const data = { highest, [field]: now };
      ensureActive();
      await tx.puzzleHint.upsert({
        where: hintWhere,
        create: { ...identity, ...data },
        update: data,
      });
      if (level >= 2 && current && current.stage > 0) {
        await tx.puzzleReview.update({ where, data: { stage: 0 } });
      }
      ensureActive();
      return highest;
    });
  }

  async queue(
    learner: { id: string; username: string },
    now: Date,
    limit: number,
    cursor?: QueueCursor,
  ) {
    const afterDue = cursor
      ? Prisma.sql`AND (0, r."nextReviewAt", p.id) > (${cursor.order}::int, ${cursor.dueAt}::timestamptz, ${cursor.id}::uuid)`
      : Prisma.empty;
    const afterNew = cursor
      ? Prisma.sql`AND (1, 'epoch'::timestamptz, p.id) > (${cursor.order}::int, ${cursor.dueAt}::timestamptz, ${cursor.id}::uuid)`
      : Prisma.empty;
    // A full due page needs no new puzzles, including the row used to detect a next page.
    const pageSize = limit + 1;
    const rows = await this.database.client.$queryRaw<QueueRow[]>`
      WITH due AS (
        SELECT p.id, r."cycleId", r.stage, r."nextReviewAt", 0 AS "order",
          r."nextReviewAt" AS "dueAt"
        FROM "PuzzleReview" r
        JOIN (${eligible(learner.username)}) p ON p.id = r."puzzleId"
        WHERE r."learnerId" = ${learner.id}::uuid AND r."nextReviewAt" <= ${now}::timestamptz
          ${afterDue}
        ORDER BY r."nextReviewAt", p.id LIMIT ${pageSize}
      ), fresh AS (
        SELECT p.id, NULL::uuid AS "cycleId", 0 AS stage, NULL::timestamptz AS "nextReviewAt",
          1 AS "order", 'epoch'::timestamptz AS "dueAt"
        FROM (${eligible(learner.username)}) p
        WHERE NOT EXISTS (
          SELECT 1 FROM "PuzzleReview" r
          WHERE r."puzzleId" = p.id AND r."learnerId" = ${learner.id}::uuid
        ) AND (SELECT count(*) FROM due) < ${pageSize}
          ${afterNew}
        ORDER BY p.id LIMIT ${pageSize}
      ), page AS (
        SELECT * FROM (SELECT * FROM due UNION ALL SELECT * FROM fresh) candidates
        ORDER BY "order", "dueAt", id LIMIT ${pageSize}
      )
      SELECT page.*, p."initialFen", p.color, a."gameId", m."moveNumber",
        coalesce(h.highest, 0) AS "hintLevel"
      FROM page
      JOIN "Puzzle" p ON p.id = page.id
      JOIN "Mistake" m ON m.id = p."mistakeId"
      JOIN "Analysis" a ON a.id = m."analysisId"
      LEFT JOIN "PuzzleHint" h ON h."puzzleId" = page.id AND h."learnerId" = ${learner.id}::uuid
        AND h."cycleKey" = coalesce(page."cycleId", ${initialCycleKey}::uuid)
      ORDER BY page."order", page."dueAt", page.id`;
    return rows;
  }

  async progress(learner: { id: string; username: string }, now: Date) {
    const [row] = await this.database.client.$queryRaw<
      {
        totalPuzzles: number;
        newPuzzles: number;
        duePuzzles: number;
        scheduledPuzzles: number;
        masteredPuzzles: number;
        totalAttempts: number;
        correctAttempts: number;
        incorrectAttempts: number;
        correctUnassisted: number;
        correctAssisted: number;
        incorrectUnassisted: number;
        hintedCycles: number;
        hintRequests: number;
      }[]
    >`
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
          count(*) FILTER (WHERE outcome = 'CORRECT' AND "hintLevel" = 0)::int AS "correctUnassisted",
          count(*) FILTER (WHERE outcome = 'CORRECT' AND "hintLevel" > 0)::int AS "correctAssisted",
          count(*) FILTER (WHERE outcome = 'INCORRECT' AND "hintLevel" = 0)::int AS "incorrectUnassisted",
          count(*) FILTER (WHERE outcome = 'INCORRECT')::int AS "incorrectAttempts"
        FROM "PuzzleAttempt" WHERE "learnerId" = ${learner.id}::uuid
      ), hints AS (
        SELECT count(*)::int AS "hintedCycles",
          coalesce(sum(num_nonnulls("pieceAt", "moveAt", "explainedAt")), 0)::int AS "hintRequests"
        FROM "PuzzleHint" WHERE "learnerId" = ${learner.id}::uuid
      )
      SELECT * FROM inventory CROSS JOIN attempts CROSS JOIN hints`;
    if (!row) throw new Error('Training progress query returned no aggregate row');
    const graded = row.correctUnassisted + row.incorrectUnassisted;
    return {
      ...row,
      availablePuzzles: row.newPuzzles + row.duePuzzles,
      accuracy: graded ? row.correctUnassisted / graded : null,
    };
  }

  history(learnerId: string, limit: number, cursor?: HistoryCursor) {
    return this.database.client.puzzleAttempt.findMany({
      where: {
        learnerId,
        ...(cursor && {
          OR: [
            { attemptedAt: { lt: cursor.attemptedAt } },
            { attemptedAt: cursor.attemptedAt, id: { lt: cursor.id } },
          ],
        }),
      },
      orderBy: [{ attemptedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      select: {
        id: true,
        puzzleId: true,
        move: true,
        outcome: true,
        attemptedAt: true,
        hintLevel: true,
        stageAfter: true,
        nextReviewAfter: true,
        puzzle: {
          select: {
            color: true,
            mistake: {
              select: { ply: true, moveNumber: true, analysis: { select: { gameId: true } } },
            },
          },
        },
      },
    });
  }
}
