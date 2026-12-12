import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import type { TrainingLine } from '../analysis/analysis-contract.js';
import { DatabaseService } from '../database/database.service.js';
import type { PlayerColor, Prisma } from '../generated/prisma/client.js';

export const exerciseFingerprint = 'training-exercise-v1';

interface SourceMistake {
  id: string;
  fen: string;
  color: PlayerColor;
  playedMove: string;
  analysis: { engineVersion: string | null };
}

const exerciseIdentity = (mistakeId: string) => ({
  mistakeId_fingerprint: { mistakeId, fingerprint: exerciseFingerprint },
});

const publicFields = {
  id: true,
  status: true,
  initialFen: true,
  color: true,
  createdAt: true,
  mistake: {
    select: {
      ply: true,
      moveNumber: true,
      analysis: {
        select: { game: { select: { id: true, whiteUsername: true, blackUsername: true } } },
      },
    },
  },
} satisfies Prisma.PuzzleSelect;

function publicPuzzle(row: Prisma.PuzzleGetPayload<{ select: typeof publicFields }>) {
  const { mistake, status, ...metadata } = row;
  const { game } = mistake.analysis;
  return {
    ...metadata,
    mode: status === 'REVIEW' ? 'review' : 'solve',
    gameId: game.id,
    ply: mistake.ply,
    moveNumber: mistake.moveNumber,
    playerUsername: row.color === 'WHITE' ? game.whiteUsername : game.blackUsername,
  };
}

const viewable = { status: { in: ['READY', 'REVIEW'] } } satisfies Prisma.PuzzleWhereInput;

@Injectable()
export class PuzzlesRepository {
  constructor(private readonly database: DatabaseService) {}

  candidates(analysisId: string, afterPly: number, limit: number) {
    return this.database.client.mistake.findMany({
      where: { analysisId, ply: { gt: afterPly } },
      select: {
        id: true,
        fen: true,
        color: true,
        playedMove: true,
        ply: true,
        training: true,
        analysis: { select: { engineVersion: true } },
      },
      orderBy: { ply: 'asc' },
      take: limit + 1,
    });
  }

  countCandidates(analysisId: string, afterPly: number) {
    return this.database.client.mistake.count({ where: { analysisId, ply: { gt: afterPly } } });
  }

  async materialize(tx: Prisma.TransactionClient, mistake: SourceMistake, answer?: TrainingLine) {
    const [inserted] = await tx.puzzle.createManyAndReturn({
      data: {
        mistakeId: mistake.id,
        fingerprint: exerciseFingerprint,
        attemptId: randomUUID(),
        leaseUntil: new Date(),
        settings: { version: 1 },
        initialFen: mistake.fen,
        color: mistake.color,
        playedMove: mistake.playedMove,
        engineVersion: mistake.analysis.engineVersion,
        status: answer ? 'READY' : 'REVIEW',
        ...(answer && { solution: answer.move, principalVariation: answer.variation }),
      },
      skipDuplicates: true,
      select: { id: true, status: true },
    });
    if (inserted) return { ...inserted, created: true };
    const existing = await tx.puzzle.findUniqueOrThrow({
      where: exerciseIdentity(mistake.id),
      select: { id: true, status: true },
    });
    return { ...existing, created: false };
  }

  async list(
    limit: number,
    after?: string,
    gameId?: string,
    username?: string,
    reviewOnly = false,
  ) {
    const rows = await this.database.client.puzzle.findMany({
      where: {
        status: reviewOnly ? 'REVIEW' : viewable.status,
        fingerprint: exerciseFingerprint,
        ...(after && { id: { gt: after } }),
        ...(gameId && { mistake: { analysis: { gameId } } }),
        ...(username && {
          OR: [
            { color: 'WHITE', mistake: { analysis: { game: { whiteUsername: username } } } },
            { color: 'BLACK', mistake: { analysis: { game: { blackUsername: username } } } },
          ],
        }),
      },
      orderBy: { id: 'asc' },
      take: limit + 1,
      select: publicFields,
    });
    const puzzles = rows.slice(0, limit).map(publicPuzzle);
    return { puzzles, nextCursor: rows.length > limit ? (puzzles.at(-1)?.id ?? null) : null };
  }

  async details(id: string) {
    const row = await this.database.client.puzzle.findUnique({
      where: { id, ...viewable },
      select: publicFields,
    });
    return row && publicPuzzle(row);
  }

  solution(id: string) {
    return this.database.client.puzzle.findUnique({
      where: { id, ...viewable },
      select: {
        status: true,
        initialFen: true,
        color: true,
        solution: true,
        playedMove: true,
        mistake: { select: { training: true } },
      },
    });
  }

  hintContext(id: string) {
    return this.database.client.puzzle.findUnique({
      where: { id, status: 'READY', fingerprint: exerciseFingerprint },
      select: {
        initialFen: true,
        color: true,
        solution: true,
        playedMove: true,
        principalVariation: true,
        mistake: {
          select: {
            training: true,
            bestMove: true,
            bestEvaluation: true,
            playedEvaluation: true,
            centipawnLoss: true,
            principalVariation: true,
            analysis: { select: { engineVersion: true, settings: true } },
          },
        },
      },
    });
  }

  review(id: string) {
    return this.database.client.puzzle.findUnique({
      where: { id, status: 'REVIEW' },
      select: {
        mistake: {
          select: {
            training: true,
            playedMove: true,
            bestMove: true,
            bestEvaluation: true,
            playedEvaluation: true,
            principalVariation: true,
          },
        },
      },
    });
  }
}
