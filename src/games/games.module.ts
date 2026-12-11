import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { ChessComClient } from './chesscom/chesscom.client.js';
import { GamesController } from './games.controller.js';
import { GamesRepository } from './games.repository.js';
import { ImportGames } from './import-games.js';

@Module({
  imports: [DatabaseModule],
  controllers: [GamesController],
  providers: [
    GamesRepository,
    ImportGames,
    {
      provide: ChessComClient,
      useFactory: () =>
        new ChessComClient({
          userAgent: process.env.CHESSCOM_USER_AGENT ?? 'ChessReplay/0.1',
        }),
    },
  ],
  exports: [GamesRepository],
})
export class GamesModule {}
