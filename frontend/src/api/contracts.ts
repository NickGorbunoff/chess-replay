import { z } from 'zod';

const count = z.number().int().nonnegative();
const positive = z.number().int().positive();
const id = z.uuid();
const date = z.iso.datetime({ offset: true });
const color = z.enum(['WHITE', 'BLACK']);
const cursor = z.string().min(1).nullable();
const uci = z.string().regex(/^[a-h][1-8][a-h][1-8][qrbn]?$/);

const game = z.object({
  id,
  provider: z.string(),
  sourceUrl: z.httpUrl(),
  whiteUsername: z.string(),
  blackUsername: z.string(),
  endedAt: date,
});
export const gameDetails = game.extend({ pgn: z.string().min(1) });
export const gamePage = z.object({ games: z.array(game), nextCursor: cursor });
export const imported = z.object({
  username: z.string(),
  selectedCount: count,
  importedCount: count,
  existingCount: count,
  gameIds: z.array(id),
  scanStatus: z.enum(['complete', 'archive_limit_reached', 'deadline_reached']),
});

const operationStatus = z.enum(['QUEUED', 'RUNNING', 'RETRYING', 'FAILED', 'COMPLETED']);
export type OperationStatus = z.infer<typeof operationStatus>;

export const analysisSummary = z.object({
  id,
  status: operationStatus,
  attempts: count,
  retryable: z.boolean(),
  scope: z.enum(['BOTH', 'WHITE', 'BLACK']),
  mistakeCount: count,
  createdAt: date,
  durationMs: count.nullable(),
  engineVersion: z.string().nullable(),
  positions: count.nullable(),
  failureCode: z.string().nullable(),
});
const evaluation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cp'), value: z.number().int(), winning: z.null() }),
  z.object({ kind: z.literal('mate'), value: z.number().int(), winning: z.boolean() }),
]);
export const analysisDetails = analysisSummary.extend({
  mistakes: z.array(
    z.object({
      id,
      ply: positive,
      moveNumber: positive,
      color,
      fen: z.string().min(1),
      playedMove: uci,
      bestMove: uci,
      bestEvaluation: evaluation,
      playedEvaluation: evaluation,
      centipawnLoss: count.nullable(),
    }),
  ),
});
export const analysisRun = z.object({
  id,
  status: operationStatus,
  statusUrl: z.string(),
  durationMs: count.nullable(),
  mistakeCount: count,
  reused: z.boolean(),
});
export const acceptedRetry = z.object({ id, status: z.literal('QUEUED'), statusUrl: z.string() });
export const generation = z.object({
  id,
  status: operationStatus,
  attempts: count,
  failureCode: z.string().nullable(),
  retryable: z.boolean(),
  totalCount: count,
  processedCount: count,
  failedCount: count,
  createdCount: count,
  existingCount: count,
  rejectedCount: count,
  reviewCount: count,
  puzzleIds: z.array(id),
  rejections: z.array(z.object({ ply: positive, reason: z.string().nullable() })),
  nextAfterPly: positive.nullable(),
});
export const generations = z.array(generation);
export type Generation = z.infer<typeof generation>;

export const puzzle = z.object({
  id,
  initialFen: z.string().min(1),
  mode: z.enum(['solve', 'review']),
  color,
  gameId: id,
  playerUsername: z.string(),
  ply: positive,
  moveNumber: positive,
  createdAt: date,
});
export const puzzlePage = z.object({ puzzles: z.array(puzzle), nextCursor: cursor });
export const checked = z.object({
  correct: z.boolean(),
  outcome: z.enum(['correct', 'incorrect', 'unrated']),
});
export const exerciseReview = z.object({
  playedMove: uci,
  lines: z.array(z.object({ move: uci, evaluation, variation: z.array(uci).min(1) })),
});
export const apiError = z.object({
  code: z.string(),
  message: z.string(),
  progress: z.unknown().optional(),
});

export type Game = z.infer<typeof game>;
export type AnalysisSummary = z.infer<typeof analysisSummary>;
export type Puzzle = z.infer<typeof puzzle>;

const outcome = z.enum(['CORRECT', 'INCORRECT', 'UNRATED']);
const stage = z.number().int().min(0).max(4);
export const learner = z.object({ id, username: z.string() });
export const trainingPuzzle = puzzle
  .extend({
    availability: z.enum(['new', 'due']),
    cycleId: z.uuid().nullable(),
    stage,
    nextReviewAt: date.nullable(),
  })
  .omit({ mode: true, playerUsername: true, createdAt: true, ply: true });
export const trainingQueue = z.object({ puzzles: z.array(trainingPuzzle), nextCursor: cursor });
export const trainingProgress = z.object({
  totalPuzzles: count,
  availablePuzzles: count,
  newPuzzles: count,
  duePuzzles: count,
  scheduledPuzzles: count,
  masteredPuzzles: count,
  totalAttempts: count,
  correctAttempts: count,
  incorrectAttempts: count,
  accuracy: z.number().min(0).max(1).nullable(),
});
export const trainingAttempt = z.object({
  id,
  correct: z.boolean(),
  outcome,
  attemptedAt: date,
  stage,
  cycleId: id,
  nextReviewAt: date.nullable(),
  status: z.enum(['due', 'scheduled', 'mastered']),
});
export const trainingHistory = z.object({
  attempts: z.array(
    z.object({
      id,
      puzzleId: id,
      move: uci,
      outcome,
      attemptedAt: date,
      stageAfter: stage,
      nextReviewAfter: date.nullable(),
      color,
      gameId: id,
      ply: positive,
      moveNumber: positive,
    }),
  ),
  nextCursor: cursor,
});

export type TrainingPuzzle = z.infer<typeof trainingPuzzle>;
export type TrainingProgress = z.infer<typeof trainingProgress>;
