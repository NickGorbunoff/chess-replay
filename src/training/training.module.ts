import { Module } from '@nestjs/common';
import { AnalysisCoreModule } from '../analysis/analysis.module.js';
import {
  DeterministicExplanationProvider,
  explanationProvider,
} from '../explanations/explanation-provider.js';
import { DatabaseModule } from '../database/database.module.js';
import { PuzzlesCoreModule, PuzzlesModule } from '../puzzles/puzzles.module.js';
import { TrainingClock } from './training-clock.js';
import { TrainingController } from './training.controller.js';
import { TrainingRepository } from './training.repository.js';
import { TrainingService } from './training.service.js';

@Module({
  imports: [DatabaseModule, PuzzlesModule, PuzzlesCoreModule, AnalysisCoreModule],
  controllers: [TrainingController],
  providers: [
    TrainingClock,
    TrainingRepository,
    TrainingService,
    { provide: explanationProvider, useClass: DeterministicExplanationProvider },
  ],
})
export class TrainingModule {}
