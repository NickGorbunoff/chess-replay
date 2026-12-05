import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import type { PlayerColor, Prisma } from '../generated/prisma/client.js';
import type { PuzzleValidation } from './puzzle-contract.js';

interface SourceMistake {
  id: string;
  fen: string;
  color: PlayerColor;
  playedMove: string;
}

const outcome = {
  id: true, status: true, rejectionReason: true, leaseUntil: true,
} satisfies Prisma.PuzzleSelect;

const publicFields = {
  id: true,
  initialFen: true,
  color: true,
  createdAt: true,
  mistake: { select: {
    ply: true, moveNumber: true,
    analysis: { select: { game: { select: { id: true, whiteUsername: true, blackUsername: true } } } },
  } },
} satisfies Prisma.PuzzleSelect;

function publicPuzzle(row: Prisma.PuzzleGetPayload<{ select: typeof publicFields }>) {
  const { mistake, ...metadata } = row;
  const { game } = mistake.analysis;
  return {
    ...metadata, gameId: game.id, ply: mistake.ply, moveNumber: mistake.moveNumber,
    playerUsername: row.color === 'WHITE' ? game.whiteUsername : game.blackUsername,
  };
}

@Injectable()
export class PuzzlesRepository {
  constructor(private readonly database: DatabaseService) {}

  analysisStatus(id: string) {
    return this.database.client.analysis.findUnique({ where: { id }, select: { status: true } });
  }

  candidates(analysisId: string, afterPly: number, limit: number) {
    return this.database.client.mistake.findMany({
      where: { analysisId, ply: { gt: afterPly } },
      select: { id: true, fen: true, color: true, playedMove: true, bestMove: true, ply: true },
      orderBy: { ply: 'asc' },
      take: limit + 1,
    });
  }

  findOutcome(mistakeId: string, fingerprint: string) {
    return this.database.client.puzzle.findUnique({
      where: { mistakeId_fingerprint: { mistakeId, fingerprint } },
      select: outcome,
    });
  }

  async claim(mistake: SourceMistake, fingerprint: string, settings: Prisma.InputJsonObject, leaseMs: number) {
    const now = new Date();
    const identity = { mistakeId: mistake.id, fingerprint };
    const attempt = { attemptId: randomUUID(), leaseUntil: new Date(+now + leaseMs) };
    const [inserted] = await this.database.client.puzzle.createManyAndReturn({
      data: {
        ...identity, ...attempt, settings, status: 'VALIDATING',
        initialFen: mistake.fen, color: mistake.color, playedMove: mistake.playedMove,
      },
      skipDuplicates: true,
      select: { id: true },
    });
    if (inserted) return { id: inserted.id, attemptId: attempt.attemptId };

    const [reclaimed] = await this.database.client.puzzle.updateManyAndReturn({
      where: { ...identity, status: 'VALIDATING', leaseUntil: { lte: now } },
      data: attempt,
      select: { id: true },
    });
    return reclaimed && { id: reclaimed.id, attemptId: attempt.attemptId };
  }

  async finish(id: string, attemptId: string, result: PuzzleValidation): Promise<boolean> {
    const data: Prisma.PuzzleUpdateManyMutationInput = result.kind === 'accepted'
      ? { status: 'READY', solution: result.solution, principalVariation: result.variation, engineVersion: result.engineVersion }
      : { status: 'REJECTED', rejectionReason: result.reason };
    const { count } = await this.database.client.puzzle.updateMany({
      where: { id, attemptId, status: 'VALIDATING' }, data,
    });
    return count === 1;
  }

  async release(id: string, attemptId: string) {
    await this.database.client.puzzle.deleteMany({ where: { id, attemptId, status: 'VALIDATING' } });
  }

  async list(limit: number, after?: string, gameId?: string, username?: string) {
    const rows = await this.database.client.puzzle.findMany({
      where: {
        status: 'READY',
        id: after ? { gt: after } : undefined,
        mistake: gameId ? { analysis: { gameId } } : undefined,
        OR: username ? [
          { color: 'WHITE', mistake: { analysis: { game: { whiteUsername: username } } } },
          { color: 'BLACK', mistake: { analysis: { game: { blackUsername: username } } } },
        ] : undefined,
      },
      orderBy: { id: 'asc' }, take: limit + 1, select: publicFields,
    });
    const puzzles = rows.slice(0, limit).map(publicPuzzle);
    return { puzzles, nextCursor: rows.length > limit ? puzzles.at(-1)?.id ?? null : null };
  }

  async details(id: string) {
    const row = await this.database.client.puzzle.findUnique({
      where: { id, status: 'READY' }, select: publicFields,
    });
    return row && publicPuzzle(row);
  }

  solution(id: string) {
    return this.database.client.puzzle.findUnique({
      where: { id, status: 'READY' }, select: { initialFen: true, color: true, solution: true },
    });
  }
}
