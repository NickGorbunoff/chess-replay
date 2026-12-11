import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpException,
  NotFoundException,
  Param,
  Post,
  Query,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ChessComError, normalizeChessComUsername } from './chesscom/chesscom.client.js';
import { GameIdentityConflictError, GamesRepository, type GameCursor } from './games.repository.js';
import { ImportGames, ImportPersistenceError } from './import-games.js';

const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

const upstreamErrors: Record<ChessComError['code'], { status: number; message: string }> = {
  player_not_found: { status: 404, message: 'Chess.com player not found' },
  archive_scan_limit_reached: { status: 503, message: 'Chess.com archive scan limit reached' },
  request_timeout: { status: 504, message: 'Chess.com did not respond in time' },
  rate_limited: { status: 503, message: 'Chess.com is rate limiting requests' },
  upstream_server_error: { status: 502, message: 'Chess.com returned a server error' },
  upstream_http_error: { status: 502, message: 'Chess.com returned an unexpected HTTP status' },
  invalid_upstream_response: { status: 502, message: 'Chess.com returned an invalid response' },
  network_error: { status: 502, message: 'Could not reach Chess.com' },
};

function invalidInput(message: string): BadRequestException {
  return new BadRequestException({ code: 'invalid_input', message });
}

function readUsername(value: unknown): string {
  const username = normalizeChessComUsername(value);
  if (!username)
    throw invalidInput('username must contain only letters, digits, underscores, or hyphens');
  return username;
}

function readImportRequest(body: unknown): { username: string; limit: number } {
  if (typeof body !== 'object' || body === null || Array.isArray(body) || !('username' in body)) {
    throw invalidInput('A JSON body with a username is required');
  }
  const username = readUsername(body.username);
  const limit = 'limit' in body ? body.limit : 20;
  if (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw invalidInput('limit must be an integer from 1 to 20');
  }
  return { username, limit };
}

function readPageSize(value: unknown): number {
  if (value === undefined) return 20;
  if (
    typeof value !== 'string' ||
    !/^[0-9]{1,3}$/.test(value) ||
    Number(value) < 1 ||
    Number(value) > 100
  ) {
    throw invalidInput('limit must be an integer from 1 to 100');
  }
  return Number(value);
}

function readCursor(value: unknown): GameCursor | undefined {
  if (value === undefined) return undefined;
  const error = invalidInput('cursor must be a value returned in nextCursor');
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{1,100}$/.test(value)) throw error;

  const bytes = Buffer.from(value, 'base64url');
  if (bytes.toString('base64url') !== value) throw error;
  const [timestamp, id, ...extra] = bytes.toString('utf8').split('|');
  if (!timestamp || extra.length || !id || !uuidPattern.test(id)) throw error;
  const endedAt = new Date(timestamp);
  if (!Number.isFinite(endedAt.getTime()) || endedAt.toISOString() !== timestamp) throw error;
  return { endedAt, id };
}

async function readDatabase<T>(query: Promise<T>): Promise<T> {
  try {
    return await query;
  } catch (error) {
    throw new ServiceUnavailableException(
      { code: 'database_error', message: 'Could not read stored games' },
      { cause: error },
    );
  }
}

@Controller('games')
export class GamesController {
  constructor(
    private readonly imports: ImportGames,
    private readonly games: GamesRepository,
  ) {}

  @Post('import')
  @HttpCode(200)
  async import(@Body() body: unknown) {
    const { username, limit } = readImportRequest(body);
    try {
      return await this.imports.execute(username, limit);
    } catch (error) {
      if (error instanceof ChessComError) {
        const { status, message } = upstreamErrors[error.code];
        throw new HttpException({ code: error.code, message }, status);
      }
      if (error instanceof ImportPersistenceError) {
        if (error.cause instanceof GameIdentityConflictError) {
          throw new HttpException(
            {
              code: 'game_identity_conflict',
              message: error.cause.message,
              progress: error.progress,
            },
            409,
          );
        }
        throw new ServiceUnavailableException({
          code: 'database_error',
          message: 'Could not persist all selected games',
          progress: error.progress,
        });
      }
      throw error;
    }
  }

  @Get()
  async list(@Query() query: Record<string, unknown>) {
    const limit = readPageSize(query.limit);
    const username = query.username === undefined ? undefined : readUsername(query.username);
    const cursor = readCursor(query.cursor);
    const { games, next } = await readDatabase(this.games.list(limit, username, cursor));
    return {
      games,
      nextCursor: next
        ? Buffer.from(`${next.endedAt.toISOString()}|${next.id}`).toString('base64url')
        : null,
    };
  }

  @Get(':id')
  async details(@Param('id') id: string) {
    if (!uuidPattern.test(id)) throw invalidInput('id must be a UUID');
    const game = await readDatabase(this.games.findById(id));
    if (!game) throw new NotFoundException({ code: 'game_not_found', message: 'Game not found' });
    return game;
  }
}
