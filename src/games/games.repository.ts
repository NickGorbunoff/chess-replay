import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';

export interface NewGame {
  provider: string;
  externalGameId: string;
  sourceUrl: string;
  pgn: string;
  whiteUsername: string;
  blackUsername: string;
  endedAt: Date;
}

export interface StoredGame extends NewGame {
  id: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface GameCursor {
  endedAt: Date;
  id: string;
}

@Injectable()
export class GamesRepository {
  constructor(private readonly database: DatabaseService) {}

  async insertIfAbsent(game: NewGame): Promise<StoredGame> {
    return (await this.insertIfAbsentWithStatus(game)).game;
  }

  async insertIfAbsentWithStatus(game: NewGame): Promise<{ game: StoredGame; created: boolean }> {
    const { provider, externalGameId, sourceUrl, pgn, whiteUsername, blackUsername, endedAt } = game;
    const [inserted] = await this.database.client.game.createManyAndReturn({
      data: { provider, externalGameId, sourceUrl, pgn, whiteUsername, blackUsername, endedAt },
      skipDuplicates: true,
    });

    if (inserted) return { game: inserted, created: true };

    // A separate statement sees the winner after PostgreSQL resolves the conflict.
    const existing = await this.database.client.game.findUniqueOrThrow({
      where: { provider_externalGameId: { provider, externalGameId } },
    });
    return { game: existing, created: false };
  }

  async list(limit: number, username?: string, cursor?: GameCursor) {
    const rows = await this.database.client.game.findMany({
      where: {
        AND: [
          username ? { OR: [{ whiteUsername: username }, { blackUsername: username }] } : {},
          cursor ? {
            OR: [
              { endedAt: { lt: cursor.endedAt } },
              { endedAt: cursor.endedAt, id: { lt: cursor.id } },
            ],
          } : {},
        ],
      },
      orderBy: [{ endedAt: 'desc' }, { id: 'desc' }],
      omit: { pgn: true },
      take: limit + 1,
    });
    const games = rows.slice(0, limit);
    return { games, next: rows.length > limit ? games.at(-1) : undefined };
  }

  findById(id: string): Promise<StoredGame | null> {
    return this.database.client.game.findUnique({ where: { id } });
  }

  async exists(id: string): Promise<boolean> {
    return (await this.database.client.game.findUnique({ where: { id }, select: { id: true } })) !== null;
  }
}
