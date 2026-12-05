import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { GamesModule } from '../games/games.module.js';
import { AnalysisController } from './analysis.controller.js';
import { AnalysisRepository } from './analysis.repository.js';
import { AnalysisSlots } from './analysis-slots.js';
import { AnalyzeGame } from './analyze-game.js';
import { PythonAnalyzer } from './python-analyzer.js';

@Module({
  imports: [DatabaseModule, GamesModule],
  controllers: [AnalysisController],
  providers: [AnalysisRepository, AnalysisSlots, AnalyzeGame, PythonAnalyzer],
  exports: [AnalysisSlots, PythonAnalyzer],
})
export class AnalysisModule {}
