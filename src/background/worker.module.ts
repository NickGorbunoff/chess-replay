import { Module } from '@nestjs/common';
import { AnalysisCoreModule } from '../analysis/analysis.module.js';
import { DatabaseModule } from '../database/database.module.js';
import { PuzzlesCoreModule } from '../puzzles/puzzles.module.js';
import { BackgroundWorker } from './background-worker.js';
import { OperationExecutor } from './operation-executor.js';
import { OperationsModule } from './operations.module.js';
import { ResultsRepository } from './results.repository.js';

@Module({
  imports: [DatabaseModule, AnalysisCoreModule, PuzzlesCoreModule, OperationsModule],
  providers: [BackgroundWorker, OperationExecutor, ResultsRepository],
})
export class WorkerModule {}
