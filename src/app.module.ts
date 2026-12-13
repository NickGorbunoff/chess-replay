import { Module } from '@nestjs/common';
import { AnalysisModule } from './analysis/analysis.module.js';
import { DashboardModule } from './dashboard/dashboard.module.js';
import { DatabaseModule } from './database/database.module.js';
import { GamesModule } from './games/games.module.js';
import { HealthController } from './health/health.controller.js';
import { PuzzlesModule } from './puzzles/puzzles.module.js';
import { TrainingModule } from './training/training.module.js';

@Module({
  imports: [
    DashboardModule,
    DatabaseModule,
    GamesModule,
    AnalysisModule,
    PuzzlesModule,
    TrainingModule,
  ],
  controllers: [HealthController],
})
export class AppModule {}
