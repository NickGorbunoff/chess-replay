import { Module } from '@nestjs/common';
import { OperationsModule } from '../background/operations.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { GamesModule } from '../games/games.module.js';
import { AnalysisController } from './analysis.controller.js';
import { AnalysisRepository } from './analysis.repository.js';
import { AnalysisSlots } from './analysis-slots.js';
import { AnalyzeGame } from './analyze-game.js';
import { PythonAnalyzer } from './python-analyzer.js';

@Module({
  imports: [DatabaseModule],
  providers: [AnalysisRepository, AnalysisSlots, PythonAnalyzer],
  exports: [AnalysisRepository, AnalysisSlots, PythonAnalyzer],
})
export class AnalysisCoreModule {}

@Module({
  imports: [GamesModule, AnalysisCoreModule, OperationsModule],
  controllers: [AnalysisController],
  providers: [AnalyzeGame],
})
export class AnalysisModule {}
