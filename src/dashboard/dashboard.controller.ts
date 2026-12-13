import {
  BadRequestException,
  Controller,
  Get,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { normalizeChessComUsername } from '../games/chesscom/chesscom.client.js';
import { DashboardRepository } from './dashboard.repository.js';

@Controller('dashboard')
export class DashboardController {
  constructor(private readonly dashboard: DashboardRepository) {}

  @Get('summary')
  async summary(@Query('username') input: unknown) {
    const username = normalizeChessComUsername(input);
    if (!username) {
      throw new BadRequestException({
        code: 'invalid_input',
        message: 'Invalid Chess.com username',
      });
    }
    try {
      return await this.dashboard.summary(username);
    } catch (error) {
      throw new ServiceUnavailableException(
        { code: 'database_error', message: 'Could not read dashboard summary' },
        { cause: error },
      );
    }
  }
}
