import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { Prisma } from '../generated/prisma/client.js';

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

export class GameIdentityConflictError extends Error {
  constructor() {
    super('Chess.com UUID and URL conflict with stored game identities');
  }
}

@Injectable()
export class GamesRepository {
  constructor(private readonly database: DatabaseService) {}

  async insertIfAbsent(game: NewGame): Promise<StoredGame> {
    return (await this.insertIfAbsentWithStatus(game)).game;
  }

  async insertIfAbsentWithStatus(
    game: NewGame,
    aliases: readonly string[] = [],
  ): Promise<{ game: StoredGame; created: boolean }> {
    const { provider, externalGameId, sourceUrl, pgn, whiteUsername, blackUsername, endedAt } =
      game;
    const data = {
      provider,
      externalGameId,
      sourceUrl,
      pgn,
      whiteUsername,
      blackUsername,
      endedAt,
    };
    if (provider === 'chess.com') return this.reconcileChessComGame(data, aliases);

    const [inserted] = await this.database.client.game.createManyAndReturn({
      data,
      skipDuplicates: true,
    });

    if (inserted) return { game: inserted, created: true };

    // A separate statement sees the winner after PostgreSQL resolves the conflict.
    const existing = await this.database.client.game.findUniqueOrThrow({
      where: { provider_externalGameId: { provider, externalGameId } },
    });
    return { game: existing, created: false };
  }

  private async reconcileChessComGame(
    data: NewGame,
    aliases: readonly string[],
  ): Promise<{ game: StoredGame; created: boolean }> {
    const { provider, externalGameId, sourceUrl } = data;
    const urls = [...new Set([sourceUrl, ...aliases])].sort();
    const hasUuid = !externalGameId.startsWith('url:');
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.database.client.$transaction(
          async (transaction) => {
            const byExternalId = await transaction.game.findUnique({
              where: { provider_externalGameId: { provider, externalGameId } },
            });
            const registered = await transaction.chessComGameUrl.findMany({
              where: { url: { in: urls } },
              include: { game: true },
            });
            const matched = byExternalId ?? registered[0]?.game;
            if (matched && registered.some((entry) => entry.gameId !== matched.id))
              throw new GameIdentityConflictError();

            let existing = matched;
            const created = !existing;
            if (!existing) {
              // The database registers the primary URL when a Chess.com game is inserted.
              existing = await transaction.game.create({ data });
            } else if (hasUuid && existing.externalGameId !== externalGameId) {
              if (!existing.externalGameId.startsWith('url:'))
                throw new GameIdentityConflictError();
              existing = await transaction.game.update({
                where: { id: existing.id },
                data: { externalGameId, updatedAt: existing.updatedAt },
              });
            }
            const known = new Set(registered.map(({ url }) => url));
            if (created) known.add(sourceUrl);
            const gameId = existing.id;
            const missing = urls.filter((url) => !known.has(url));
            if (missing.length) {
              await transaction.chessComGameUrl.createMany({
                data: missing.map((url) => ({ url, gameId })),
              });
            }
            return { game: existing, created };
          },
          { isolationLevel: 'Serializable' },
        );
      } catch (error) {
        if (
          attempt === 5 ||
          !(error instanceof Prisma.PrismaClientKnownRequestError) ||
          (error.code !== 'P2034' && error.code !== 'P2002')
        )
          throw error;
        // A concurrent insert or promotion won. Read its committed identities on retry.
      }
    }
  }

  async list(limit: number, username?: string, cursor?: GameCursor) {
    const rows = await this.database.client.game.findMany({
      where: {
        AND: [
          username ? { OR: [{ whiteUsername: username }, { blackUsername: username }] } : {},
          cursor
            ? {
                OR: [
                  { endedAt: { lt: cursor.endedAt } },
                  { endedAt: cursor.endedAt, id: { lt: cursor.id } },
                ],
              }
            : {},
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
    return (
      (await this.database.client.game.findUnique({ where: { id }, select: { id: true } })) !== null
    );
  }
}
