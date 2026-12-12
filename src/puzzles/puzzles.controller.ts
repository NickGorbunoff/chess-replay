import type { ServerResponse } from 'node:http';
import { operationLocation } from '../background/operation-location.js';
import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  Post,
  Query,
  Res,
} from '@nestjs/common';
import { OperationsRepository } from '../background/operations.repository.js';
import { isUciMove } from '../analysis/analysis-contract.js';
import { normalizeChessComUsername } from '../games/chesscom/chesscom.client.js';
import { isRecord } from './puzzle-contract.js';
import { respond } from './puzzle-http.js';
import { PuzzleError, PuzzlesService } from './puzzles.service.js';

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

async function cancellable<T>(
  response: ServerResponse,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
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

async function generationDatabase<T>(operation: Promise<T>) {
  try {
    return await operation;
  } catch (error) {
    throw new PuzzleError('database_error', { cause: error });
  }
}

@Controller()
export class PuzzlesController {
  constructor(
    private readonly puzzles: PuzzlesService,
    private readonly operations: OperationsRepository,
  ) {}

  @Post('analyses/:id/puzzles/generate')
  @HttpCode(202)
  generate(
    @Param('id') id: string,
    @Body() input: unknown,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const analysisId = readId(id, 'id');
    const body = input === undefined ? {} : input;
    if (!isRecord(body)) invalid('Generation settings must be an object');
    if (body.all !== undefined && typeof body.all !== 'boolean') invalid('all must be a boolean');
    if (body.all && body.limit !== undefined) invalid('all cannot be combined with limit');
    const limit = body.all ? 0 : integer(body.limit, 'limit', 1, 10, 5);
    const afterPly = integer(body.afterPly, 'afterPly', 0, 2_147_483_647, 0);
    if (body.minImprovementCp !== undefined || body.minMarginCp !== undefined) {
      invalid('Exercise thresholds are set during analysis');
    }
    return respond(
      (async () => {
        const result = await generationDatabase(
          this.operations.registerGeneration(analysisId, limit, afterPly),
        );
        if (result.error) throw new PuzzleError(result.error);
        const statusUrl = operationLocation(response, 4, 'puzzle-generations', result.operation.id);
        return { ...result.operation, statusUrl };
      })(),
    );
  }

  @Get('analyses/:id/puzzle-generations')
  history(@Param('id') id: string) {
    return respond(generationDatabase(this.operations.generations(readId(id, 'id'))));
  }

  @Get('puzzle-generations/:id')
  generation(@Param('id') id: string) {
    return respond(
      (async () => {
        const result = await generationDatabase(this.operations.generation(readId(id, 'id')));
        if (!result) throw new PuzzleError('generation_not_found');
        return result;
      })(),
    );
  }

  @Post('puzzle-generations/:id/retry')
  @HttpCode(202)
  retry(@Param('id') id: string, @Res({ passthrough: true }) response: ServerResponse) {
    const operationId = readId(id, 'id');
    return respond(
      (async () => {
        const result = await generationDatabase(this.operations.retry(operationId, 'GENERATION'));
        if (result === 'missing') throw new PuzzleError('generation_not_found');
        if (result === 'conflict') throw new PuzzleError('retry_not_available');
        const statusUrl = operationLocation(response, 3, 'puzzle-generations', operationId);
        return { id: operationId, status: 'QUEUED', statusUrl };
      })(),
    );
  }

  @Get('puzzles')
  list(@Query() query: Record<string, unknown>) {
    const { limit, cursor, gameId, username, mode } = query;
    if (limit !== undefined && (typeof limit !== 'string' || !/^\d+$/.test(limit)))
      invalid('Invalid limit');
    const pageSize = integer(limit === undefined ? undefined : Number(limit), 'limit', 1, 100, 20);
    const player = normalizeChessComUsername(username);
    if (username !== undefined && !player) invalid('Invalid player username');
    if (mode !== undefined && mode !== 'review') invalid('Invalid exercise mode');
    return respond(
      this.puzzles.list(
        pageSize,
        cursor === undefined ? undefined : readId(cursor, 'cursor'),
        gameId === undefined ? undefined : readId(gameId, 'gameId'),
        player,
        mode === 'review',
      ),
    );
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
  check(
    @Param('id') id: string,
    @Body() body: unknown,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const puzzleId = readId(id, 'id');
    const move = isRecord(body) ? body.move : undefined;
    if (!isUciMove(move)) invalid('move must use lowercase UCI notation');
    return cancellable(response, (signal) => this.puzzles.check(puzzleId, move, signal));
  }
}
