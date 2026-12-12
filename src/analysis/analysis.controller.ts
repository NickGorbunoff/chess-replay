import type { ServerResponse } from 'node:http';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import { OperationsRepository } from '../background/operations.repository.js';
import { operationLocation } from '../background/operation-location.js';
import { readAnalysisRequest } from './analysis-contract.js';
import { AnalysisError, AnalyzeGame, analysisDatabase } from './analyze-game.js';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const errors: Record<AnalysisError['code'], [number, string]> = {
  game_not_found: [404, 'Game not found'],
  analysis_not_found: [404, 'Analysis not found'],
  retry_not_available: [409, 'Analysis cannot be retried'],
  database_error: [503, 'Could not access or save analysis data'],
};

function readId(id: string): string {
  if (!uuidPattern.test(id))
    throw new BadRequestException({ code: 'invalid_input', message: 'id must be a UUID' });
  return id.toLowerCase();
}

function readBody(body: unknown) {
  try {
    return readAnalysisRequest(body === undefined ? {} : body);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Invalid analysis settings';
    throw new BadRequestException({ code: 'invalid_input', message });
  }
}

async function respond<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    if (!(error instanceof AnalysisError)) throw error;
    const [status, message] = errors[error.code];
    throw new HttpException({ code: error.code, message }, status);
  }
}

@Controller()
export class AnalysisController {
  constructor(
    private readonly analyzeGame: AnalyzeGame,
    private readonly operations: OperationsRepository,
  ) {}

  @Post('games/:id/analyze')
  async analyze(@Param('id') id: string, @Body() body: unknown, @Res() response: ServerResponse) {
    const { scope, settings } = readBody(body);
    const {
      id: analysisId,
      status,
      reused,
      durationMs,
      mistakeCount,
    } = await respond(this.analyzeGame.register(readId(id), scope, settings));
    const statusUrl = operationLocation(response, 3, 'analyses', analysisId);
    response.statusCode = status === 'COMPLETED' || status === 'FAILED' ? 200 : 202;
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify({ id: analysisId, status, reused, durationMs, mistakeCount, statusUrl }),
    );
  }

  @Post('analyses/:id/retry')
  @HttpCode(202)
  async retry(@Param('id') id: string, @Res({ passthrough: true }) response: ServerResponse) {
    const analysisId = readId(id);
    return respond(
      (async () => {
        const result = await analysisDatabase(this.operations.retry(analysisId, 'ANALYSIS'));
        if (result === 'missing') throw new AnalysisError('analysis_not_found');
        if (result === 'conflict') throw new AnalysisError('retry_not_available');
        const statusUrl = operationLocation(response, 3, 'analyses', analysisId);
        return { id: analysisId, status: 'QUEUED', statusUrl };
      })(),
    );
  }

  @Get('games/:id/analyses')
  history(@Param('id') id: string) {
    return respond(this.analyzeGame.list(readId(id)));
  }

  @Get('analyses/:id')
  details(@Param('id') id: string) {
    return respond(this.analyzeGame.details(readId(id)));
  }
}
