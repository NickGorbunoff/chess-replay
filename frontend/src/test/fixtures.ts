import type { ChessExplanation } from '../api/contracts';

export const gameId = '022cd4ef-6d63-4e8d-a02c-003f434c5f58';
export const otherGameId = '96aad316-7664-48f0-acce-e08e53e48735';
export const analysisId = 'c0d8e6e2-a8f7-4e12-8147-4a369742f64a';
export const puzzleId = '16f94ccf-30e2-4595-8a77-1a764091b13b';
export const otherPuzzleId = '2a351976-d435-45e1-b706-bacf64fa55fc';
export const date = '2026-12-05T13:00:00.000Z';
export const whiteFen = 'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4';
export const blackFen = 'rnb1k1nr/pppp1ppp/8/2b1p3/4P2q/2N2N2/PPPP1PPP/R1BQKB1R b KQkq - 4 4';
export const promotionFen = '7k/P7/8/8/8/8/8/K7 w - - 0 1';
export const game = {
  id: gameId,
  provider: 'chess.com',
  sourceUrl: 'https://www.chess.com/game/live/123456789',
  whiteUsername: 'hikaru',
  blackUsername: 'opponent',
  endedAt: date,
};
export const pgn =
  '[White "Hikaru"]\n[Black "opponent"]\n[Result "1-0"]\n\n1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qh3 1-0';
export const analysis = {
  id: analysisId,
  status: 'COMPLETED',
  attempts: 1,
  retryable: false,
  scope: 'WHITE',
  mistakeCount: 1,
  createdAt: date,
  durationMs: 2000,
  engineVersion: 'Stockfish fixture',
  positions: 4,
  failureCode: null,
  mistakes: [
    {
      id: '2211b4d7-7dfd-474d-8f3d-d64411b4c931',
      ply: 7,
      moveNumber: 4,
      color: 'WHITE',
      fen: whiteFen,
      playedMove: 'h5h3',
      bestMove: 'h5f7',
      centipawnLoss: null,
      bestEvaluation: { kind: 'mate', value: 1, winning: true },
      playedEvaluation: { kind: 'cp', value: 70, winning: null },
    },
  ],
};
export const puzzle = {
  id: puzzleId,
  mode: 'solve',
  initialFen: whiteFen,
  color: 'WHITE',
  gameId,
  playerUsername: 'hikaru',
  ply: 7,
  moveNumber: 4,
  createdAt: date,
};
export const blackPuzzle = {
  ...puzzle,
  id: otherPuzzleId,
  initialFen: blackFen,
  color: 'BLACK',
  ply: 8,
};

export const trainingLearner = { id: '39bfb2a3-4f82-42cc-9403-ee541c1d197d', username: 'hikaru' };
export const trainingCycle = 'dbdef81a-c089-4634-ad3a-e7430f544aca';
export const trainingStats = {
  totalPuzzles: 2,
  availablePuzzles: 2,
  newPuzzles: 1,
  duePuzzles: 1,
  scheduledPuzzles: 0,
  masteredPuzzles: 0,
  totalAttempts: 0,
  correctAttempts: 0,
  correctUnassisted: 0,
  correctAssisted: 0,
  incorrectUnassisted: 0,
  hintedCycles: 0,
  hintRequests: 0,
  incorrectAttempts: 0,
  accuracy: null,
};
export const newTrainingPuzzle = {
  ...puzzle,
  availability: 'new',
  hintLevel: 0,
  cycleId: null,
  stage: 0,
  nextReviewAt: null,
};
export const dueTrainingPuzzle = {
  ...blackPuzzle,
  availability: 'due',
  hintLevel: 0,
  cycleId: trainingCycle,
  stage: 0,
  nextReviewAt: date,
};

export const generationId = 'c0d8e6e2-a8f7-4e12-8147-4a369742f64b';
export const generation = {
  id: generationId,
  limit: 0,
  afterPly: 0,
  status: 'COMPLETED',
  attempts: 1,
  retryable: false,
  failureCode: null,
  totalCount: 2,
  processedCount: 2,
  failedCount: 0,
  createdCount: 2,
  existingCount: 0,
  rejectedCount: 0,
  reviewCount: 1,
  puzzleIds: [puzzleId, otherPuzzleId],
  rejections: [],
  nextAfterPly: null,
};

export const mateExplanation = {
  version: 1,
  provider: 'deterministic-v1',
  summary: 'Qxf7# delivers checkmate immediately.',
  perspective: 'WHITE',
  played: { uci: 'h5h3', san: 'Qh3', evaluation: { kind: 'cp', value: 70, winning: null } },
  solution: { uci: 'h5f7', san: 'Qxf7#', evaluation: { kind: 'mate', value: 1, winning: true } },
  evaluation: 'From White’s perspective: +0.70 after Qh3; can force mate in 1 after Qxf7#.',
  improvementCp: null,
  observations: ['Qxf7# captures a pawn and delivers checkmate.'],
  continuation: [{ uci: 'h5f7', san: 'Qxf7#' }],
  takeaway: null,
  limitations: [],
} satisfies ChessExplanation;
