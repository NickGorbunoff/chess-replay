import type { ServerResponse } from 'node:http';
import { BadRequestException, Body, Controller, Get, HttpCode, HttpException, Param, Post, Res } from '@nestjs/common';
import { readAnalysisRequest } from './analysis-contract.js';
import { AnalysisError, AnalyzeGame } from './analyze-game.js';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const errors: Record<AnalysisError['code'], { status: number; message: string }> = {
  game_not_found: { status: 404, message: 'Game not found' },
  analysis_not_found: { status: 404, message: 'Analysis not found' },
  analysis_running: { status: 409, message: 'An equivalent analysis is already running' },
  analysis_capacity_reached: { status: 429, message: 'All local analysis slots are in use' },
  database_error: { status: 503, message: 'Could not access or save analysis data' },
  analyzer_unavailable: { status: 503, message: 'The local analyzer is unavailable' },
  analyzer_timeout: { status: 504, message: 'Analysis exceeded its time limit' },
  analyzer_failed: { status: 502, message: 'The local analyzer failed' },
  invalid_pgn: { status: 422, message: 'The analyzer could not read the stored PGN' },
  invalid_analyzer_output: { status: 502, message: 'The local analyzer returned invalid output' },
  analyzer_output_limit: { status: 502, message: 'The local analyzer exceeded an output limit' },
  analysis_cancelled: { status: 503, message: 'Analysis was cancelled' },
};

function readId(id: string): string {
  if (!uuidPattern.test(id)) throw new BadRequestException({ code: 'invalid_input', message: 'id must be a UUID' });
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
    const { status, message } = errors[error.code];
    throw new HttpException({
      code: error.code, message, ...(error.analysisId ? { analysisId: error.analysisId } : {}),
    }, status);
  }
}

@Controller()
export class AnalysisController {
  constructor(private readonly analyzeGame: AnalyzeGame) {}

  @Post('games/:id/analyze')
  @HttpCode(200)
  async analyze(@Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) response: ServerResponse) {
    const gameId = readId(id);
    const { scope, settings } = readBody(body);
    const cancellation = new AbortController();
    const cancel = () => cancellation.abort();
    response.once('close', cancel);
    if (response.destroyed) cancel();
    try {
      return await respond(this.analyzeGame.execute(gameId, scope, settings, cancellation.signal));
    } finally {
      response.removeListener('close', cancel);
    }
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
