import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { GamesModule } from '../games/games.module.js';
import { AnalysisController } from './analysis.controller.js';
import { AnalysisRepository } from './analysis.repository.js';
import { AnalyzeGame } from './analyze-game.js';
import { PythonAnalyzer } from './python-analyzer.js';

@Module({
  imports: [DatabaseModule, GamesModule],
  controllers: [AnalysisController],
  providers: [AnalysisRepository, AnalyzeGame, PythonAnalyzer],
})
export class AnalysisModule {}
