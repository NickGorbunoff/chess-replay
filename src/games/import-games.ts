import { Injectable } from '@nestjs/common';
import { ChessComClient, type ArchiveScanStatus } from './chesscom/chesscom.client.js';
import { GamesRepository } from './games.repository.js';

interface ImportSummary {
  username: string;
  selectedCount: number;
  importedCount: number;
  existingCount: number;
  gameIds: string[];
  scanStatus: ArchiveScanStatus;
}

export class ImportPersistenceError extends Error {
  constructor(
    readonly progress: ImportSummary,
    cause: unknown,
  ) {
    super('Could not persist a selected game', { cause });
  }
}

@Injectable()
export class ImportGames {
  constructor(
    private readonly chessCom: ChessComClient,
    private readonly games: GamesRepository,
  ) {}

  async execute(username: string, limit: number): Promise<ImportSummary> {
    const { games, scanStatus } = await this.chessCom.findRecentEligibleGames(username, limit);
    const summary: ImportSummary = {
      username,
      selectedCount: games.length,
      importedCount: 0,
      existingCount: 0,
      gameIds: [],
      scanStatus,
    };

    for (const game of games) {
      try {
        const { game: stored, created } = await this.games.insertIfAbsentWithStatus(
          game,
          game.aliases,
        );
        summary.gameIds.push(stored.id);
        if (created) summary.importedCount++;
        else summary.existingCount++;
      } catch (error) {
        throw new ImportPersistenceError(summary, error);
      }
    }
    return summary;
  }
}
