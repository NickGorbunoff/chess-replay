import { Module } from '@nestjs/common';
import { AnalysisModule } from '../analysis/analysis.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { PuzzlesController } from './puzzles.controller.js';
import { PuzzlesRepository } from './puzzles.repository.js';
import { PuzzlesService } from './puzzles.service.js';

@Module({
  imports: [DatabaseModule, AnalysisModule],
  controllers: [PuzzlesController],
  providers: [PuzzlesRepository, PuzzlesService],
  exports: [PuzzlesService],
})
export class PuzzlesModule {}
