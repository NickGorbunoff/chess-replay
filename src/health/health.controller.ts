import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';

@Controller('health')
export class HealthController {
  constructor(private readonly database: DatabaseService) {}

  @Get()
  async check() {
    try {
      await this.database.ping();
    } catch (error) {
      throw new ServiceUnavailableException(
        { status: 'unavailable', database: 'down' },
        { cause: error },
      );
    }
    return { status: 'ok', database: 'up' };
  }
}
