import { Module } from '@nestjs/common';
import { OperationsModule } from '../background/operations.module.js';
import { AnalysisCoreModule } from '../analysis/analysis.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { PuzzlesController } from './puzzles.controller.js';
import { PuzzlesRepository } from './puzzles.repository.js';
import { PuzzlesService } from './puzzles.service.js';

@Module({
  imports: [DatabaseModule],
  providers: [PuzzlesRepository],
  exports: [PuzzlesRepository],
})
export class PuzzlesCoreModule {}

@Module({
  imports: [AnalysisCoreModule, PuzzlesCoreModule, OperationsModule],
  controllers: [PuzzlesController],
  providers: [PuzzlesService],
  exports: [PuzzlesService],
})
export class PuzzlesModule {}
