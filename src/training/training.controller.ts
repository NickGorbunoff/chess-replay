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
  Query,
  Res,
} from '@nestjs/common';
import { isUciMove } from '../analysis/analysis-contract.js';
import { normalizeChessComUsername } from '../games/chesscom/chesscom.client.js';
import { isRecord } from '../puzzles/puzzle-contract.js';
import { respond as respondPuzzle } from '../puzzles/puzzle-http.js';
import { TrainingError } from './training-error.js';
import { TrainingService } from './training.service.js';

const errors: Record<TrainingError['code'], [number, string]> = {
  learner_not_found: [404, 'Learner not found'],
  attempt_not_found: [404, 'Successful training attempt not found'],
  puzzle_not_found: [404, 'Training puzzle not found'],
  stale_cycle: [409, 'This review cycle has changed. Refresh your queue.'],
  review_not_due: [409, 'This puzzle is not due. Use practice mode to solve it early.'],
  idempotency_conflict: [409, 'This idempotency key already belongs to another submission.'],
  database_error: [503, 'Could not access or save training data'],
  hint_cancelled: [503, 'The hint request was interrupted'],
};

function invalid(message: string): never {
  throw new BadRequestException({ code: 'invalid_input', message });
}

function object(input: unknown) {
  if (!isRecord(input)) invalid('Expected a JSON object');
  return input;
}

function id(value: unknown, name: string) {
  if (typeof value !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(value)) {
    invalid(`${name} must be a UUID`);
  }
  return value.toLowerCase();
}

function pageLimit(value: unknown) {
  if (value === undefined) return 20;
  if (
    typeof value !== 'string' ||
    !/^\d{1,2}$/.test(value) ||
    Number(value) < 1 ||
    Number(value) > 50
  ) {
    invalid('limit must be an integer from 1 to 50');
  }
  return Number(value);
}

function cursorParts(value: unknown) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !/^[\w-]{1,120}$/.test(value)) invalid('Invalid cursor');
  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) invalid('Invalid cursor');
  return bytes.toString('utf8').split('|');
}

function timestamp(value: string | undefined) {
  if (value === undefined) invalid('Invalid cursor timestamp');
  const date = new Date(value);
  if (!Number.isFinite(+date) || date.toISOString() !== value) invalid('Invalid cursor timestamp');
  return date;
}

async function respond<T>(operation: Promise<T>) {
  try {
    return await respondPuzzle(operation);
  } catch (error) {
    if (!(error instanceof TrainingError)) throw error;
    const [status, message] = errors[error.code];
    throw new HttpException({ code: error.code, message }, status);
  }
}

async function cancellable<T>(
  response: ServerResponse,
  operation: (signal: AbortSignal) => Promise<T>,
) {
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
export class TrainingController {
  constructor(private readonly training: TrainingService) {}

  @Post('learners')
  @HttpCode(200)
  learner(@Body() input: unknown) {
    const body = object(input);
    const username = normalizeChessComUsername(body.username);
    if (!username) invalid('Invalid Chess.com username');
    return respond(this.training.learner(id(body.browserId, 'browserId'), username));
  }

  @Get('training/queue')
  async queue(@Query() query: Record<string, unknown>) {
    const learnerId = id(query.learnerId, 'learnerId');
    const limit = pageLimit(query.limit);
    const parts = cursorParts(query.cursor);
    const [order, dueAt, cursorId] = parts ?? [];
    if (parts && (parts.length !== 3 || (order !== '0' && order !== '1')))
      invalid('Invalid queue cursor');
    const cursor = parts
      ? { order: Number(order), dueAt: timestamp(dueAt), id: id(cursorId, 'cursor id') }
      : undefined;
    const rows = await respond(this.training.queue(learnerId, limit, cursor));
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page.at(-1) : undefined;
    return {
      puzzles: page.map((puzzle) => ({
        id: puzzle.id,
        initialFen: puzzle.initialFen,
        color: puzzle.color,
        gameId: puzzle.gameId,
        moveNumber: puzzle.moveNumber,
        cycleId: puzzle.cycleId,
        stage: puzzle.stage,
        hintLevel: puzzle.hintLevel,
        nextReviewAt: puzzle.nextReviewAt,
        availability: puzzle.order === 0 ? 'due' : 'new',
      })),
      nextCursor: last
        ? Buffer.from(`${last.order}|${last.dueAt.toISOString()}|${last.id}`).toString('base64url')
        : null,
    };
  }

  @Post('training/attempts')
  @HttpCode(200)
  async submit(@Body() input: unknown, @Res({ passthrough: true }) response: ServerResponse) {
    const body = object(input);
    const move = body.move;
    if (!isUciMove(move)) invalid('move must use lowercase UCI notation');
    const submission = {
      learnerId: id(body.learnerId, 'learnerId'),
      puzzleId: id(body.puzzleId, 'puzzleId'),
      idempotencyKey: id(body.idempotencyKey, 'idempotencyKey'),
      move,
      cycleId: body.cycleId === null ? null : id(body.cycleId, 'cycleId'),
    };
    return cancellable(response, (signal) => this.training.submit(submission, signal));
  }

  @Post('training/puzzles/:id/hints')
  @HttpCode(200)
  hint(
    @Param('id') puzzleId: string,
    @Body() input: unknown,
    @Res({ passthrough: true }) response: ServerResponse,
  ) {
    const body = object(input);
    const level = body.level;
    if (level !== 1 && level !== 2 && level !== 3) invalid('level must be 1, 2, or 3');
    const attemptId = body.attemptId === undefined ? undefined : id(body.attemptId, 'attemptId');
    if (attemptId && (level !== 3 || body.cycleId !== undefined))
      invalid('A completed attempt supports explanation only');
    const cycle = {
      learnerId: id(body.learnerId, 'learnerId'),
      puzzleId: id(puzzleId, 'puzzleId'),
      cycleId: attemptId || body.cycleId === null ? null : id(body.cycleId, 'cycleId'),
    };
    response.setHeader('Cache-Control', 'no-store');
    return cancellable(response, (signal) => this.training.hint(cycle, level, signal, attemptId));
  }

  @Get('training/progress')
  progress(@Query('learnerId') learnerId: unknown) {
    return respond(this.training.progress(id(learnerId, 'learnerId')));
  }

  @Get('training/history')
  async history(@Query() query: Record<string, unknown>) {
    const learnerId = id(query.learnerId, 'learnerId');
    const limit = pageLimit(query.limit);
    const parts = cursorParts(query.cursor);
    if (parts && parts.length !== 2) invalid('Invalid history cursor');
    const cursor = parts
      ? { attemptedAt: timestamp(parts[0]), id: id(parts[1], 'cursor id') }
      : undefined;
    const rows = await respond(this.training.history(learnerId, limit, cursor));
    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page.at(-1) : undefined;
    return {
      attempts: page.map(({ puzzle: { color, mistake }, ...attempt }) => ({
        ...attempt,
        color,
        gameId: mistake.analysis.gameId,
        ply: mistake.ply,
        moveNumber: mistake.moveNumber,
      })),
      nextCursor: last
        ? Buffer.from(`${last.attemptedAt.toISOString()}|${last.id}`).toString('base64url')
        : null,
    };
  }
}
