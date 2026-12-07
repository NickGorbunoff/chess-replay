import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { PuzzlesModule } from '../puzzles/puzzles.module.js';
import { TrainingClock } from './training-clock.js';
import { TrainingController } from './training.controller.js';
import { TrainingRepository } from './training.repository.js';
import { TrainingService } from './training.service.js';

@Module({
  imports: [DatabaseModule, PuzzlesModule],
  controllers: [TrainingController],
  providers: [TrainingClock, TrainingRepository, TrainingService],
})
export class TrainingModule {}
