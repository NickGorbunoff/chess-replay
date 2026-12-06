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

export const analysisSummary = z.object({
  id,
  status: z.enum(['RUNNING', 'FAILED', 'COMPLETED']),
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
  status: z.literal('COMPLETED'),
  durationMs: count.nullable(),
  mistakeCount: count,
  reused: z.boolean(),
});
export const generated = z.object({
  createdCount: count,
  existingCount: count,
  rejectedCount: count,
  reviewCount: count,
  puzzleIds: z.array(id),
  rejections: z.array(z.object({ ply: positive, reason: z.string() })),
  nextAfterPly: positive.nullable(),
});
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
