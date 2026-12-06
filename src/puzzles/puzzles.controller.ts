import type { ServerResponse } from 'node:http';
import { BadRequestException, Body, Controller, Get, HttpCode, HttpException, Param, Post, Query, Res } from '@nestjs/common';
import { isUciMove } from '../analysis/analysis-contract.js';
import { normalizeChessComUsername } from '../games/chesscom/chesscom.client.js';
import { isRecord } from './puzzle-contract.js';
import { PuzzleError, PuzzlesService } from './puzzles.service.js';

const errors: Record<PuzzleError['code'], [number, string]> = {
  analysis_not_found: [404, 'Analysis not found'],
  analysis_not_completed: [409, 'Analysis has not completed'],
  puzzle_not_found: [404, 'Puzzle not found'],
  review_only: [409, 'This exercise is for review'],
  analysis_capacity_reached: [429, 'All local analysis slots are in use'],
  illegal_move: [422, 'The move is illegal in this position'],
  database_error: [503, 'Could not access or save puzzle data'],
  analyzer_unavailable: [503, 'The local analyzer is unavailable'],
  analyzer_timeout: [504, 'Puzzle validation exceeded its time limit'],
  analyzer_failed: [502, 'The local analyzer failed'],
  invalid_analyzer_output: [502, 'The local analyzer returned invalid output'],
  analyzer_output_limit: [502, 'The local analyzer exceeded an output limit'],
  analysis_cancelled: [503, 'Puzzle validation was cancelled'],
};

function invalid(message: string): never {
  throw new BadRequestException({ code: 'invalid_input', message });
}

function readId(value: unknown, name: string): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) {
    invalid(`${name} must be a UUID`);
  }
  return value.toLowerCase();
}

function integer(value: unknown, name: string, min: number, max: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    invalid(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

async function respond<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (error) {
    if (!(error instanceof PuzzleError)) throw error;
    const [status, message] = errors[error.code];
    throw new HttpException({ code: error.code, message, ...(error.progress && { progress: error.progress }) }, status);
  }
}

async function cancellable<T>(response: ServerResponse, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const cancellation = new AbortController();
  const cancel = () => cancellation.abort();
  response.once('close', cancel);
  if (response.destroyed) cancel();
  try {
    return await respond(operation(cancellation.signal));
  } finally {
    response.removeListener('close', cancel);
  }
}

@Controller()
export class PuzzlesController {
  constructor(private readonly puzzles: PuzzlesService) {}

  @Post('analyses/:id/puzzles/generate')
  @HttpCode(200)
  generate(@Param('id') id: string, @Body() input: unknown, @Res({ passthrough: true }) response: ServerResponse) {
    const analysisId = readId(id, 'id');
    const body = input === undefined ? {} : input;
    if (!isRecord(body)) invalid('Generation settings must be an object');
    const limit = integer(body.limit, 'limit', 1, 10, 5);
    const afterPly = integer(body.afterPly, 'afterPly', 0, 2_147_483_647, 0);
    if (body.minImprovementCp !== undefined || body.minMarginCp !== undefined) {
      invalid('Exercise thresholds are set during analysis');
    }
    return cancellable(response, (signal) => this.puzzles.generate(analysisId, limit, afterPly, signal));
  }

  @Get('puzzles')
  list(@Query() query: Record<string, unknown>) {
    const { limit, cursor, gameId, username } = query;
    if (limit !== undefined && (typeof limit !== 'string' || !/^\d+$/.test(limit))) invalid('Invalid limit');
    const pageSize = integer(limit === undefined ? undefined : Number(limit), 'limit', 1, 100, 20);
    const player = normalizeChessComUsername(username);
    if (username !== undefined && !player) invalid('Invalid player username');
    return respond(this.puzzles.list(pageSize,
      cursor === undefined ? undefined : readId(cursor, 'cursor'),
      gameId === undefined ? undefined : readId(gameId, 'gameId'),
      player,
    ));
  }

  @Get('puzzles/:id')
  details(@Param('id') id: string) {
    return respond(this.puzzles.details(readId(id, 'id')));
  }

  @Get('puzzles/:id/review')
  review(@Param('id') id: string) {
    return respond(this.puzzles.review(readId(id, 'id')));
  }

  @Post('puzzles/:id/check')
  @HttpCode(200)
  check(@Param('id') id: string, @Body() body: unknown, @Res({ passthrough: true }) response: ServerResponse) {
    const puzzleId = readId(id, 'id');
    const move = isRecord(body) ? body.move : undefined;
    if (!isUciMove(move)) invalid('move must use lowercase UCI notation');
    return cancellable(response, (signal) => this.puzzles.check(puzzleId, move, signal));
  }
}
