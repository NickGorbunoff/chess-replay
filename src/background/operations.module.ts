import { Module } from '@nestjs/common';
import { DatabaseModule } from '../database/database.module.js';
import { OperationsRepository } from './operations.repository.js';

@Module({
  imports: [DatabaseModule],
  providers: [OperationsRepository],
  exports: [OperationsRepository],
})
export class OperationsModule {}
