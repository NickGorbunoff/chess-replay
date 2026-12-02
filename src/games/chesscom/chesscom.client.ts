import type { NewGame } from '../games.repository.js';

const apiOrigin = 'https://api.chess.com';
const monthPattern = /^\d{4}\/(0[1-9]|1[0-2])$/;
const uuidPattern = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const eligibleTimeClasses = new Set(['rapid', 'blitz', 'bullet']);

export interface ChessComClientOptions {
  userAgent: string;
  requestTimeoutMs?: number;
  deadlineMs?: number;
  maxArchives?: number;
}

export type ChessComErrorCode =
  | 'player_not_found'
  | 'archive_scan_limit_reached'
  | 'request_timeout'
  | 'rate_limited'
  | 'upstream_server_error'
  | 'upstream_http_error'
  | 'invalid_upstream_response'
  | 'network_error';

export class ChessComError extends Error {
  constructor(readonly code: ChessComErrorCode, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ChessComError';
  }
}

export interface ChessComArchivedGame {
  url: string;
  uuid?: string;
  pgn?: string;
  rules: string;
  time_class: string;
  end_time: number;
  white: { username: string };
  black: { username: string };
}

export type LatestGameResult = { kind: 'found'; game: NewGame } | { kind: 'no_eligible_games' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizedUsername(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim().toLowerCase();
  return /^[a-z0-9_-]+$/.test(name) ? name : undefined;
}

function playerPath(username: string): string {
  const name = normalizedUsername(username);
  if (!name) throw new RangeError('Invalid Chess.com username');
  return `/pub/player/${name}/games`;
}

function invalidResponse(message: string, cause?: unknown): ChessComError {
  return new ChessComError('invalid_upstream_response', message, { cause });
}

function canonicalGameUrl(value: unknown): string | undefined {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (!url || !['https:', 'http:'].includes(url.protocol) || url.username ||
      url.password || url.port || !['www.chess.com', 'chess.com'].includes(url.hostname)) {
    return undefined;
  }

  const path = url.pathname.replace(/\/+$/, '').replace(/^\/live\/game\//, '/game/live/');
  return path ? `https://www.chess.com${path}` : undefined;
}

function parseGame(value: unknown, index: number): ChessComArchivedGame {
  const invalidGame = () => invalidResponse(`Chess.com monthly archive has an invalid game at index ${index}`);
  if (!isRecord(value)) throw invalidGame();

  const { uuid, pgn, rules, time_class, end_time, white, black } = value;
  const url = canonicalGameUrl(value.url);
  const whiteUsername = normalizedUsername(isRecord(white) ? white.username : undefined);
  const blackUsername = normalizedUsername(isRecord(black) ? black.username : undefined);
  if (!url || !whiteUsername || !blackUsername ||
      typeof rules !== 'string' || !rules.trim() ||
      typeof time_class !== 'string' || !time_class.trim() ||
      typeof end_time !== 'number' || !Number.isSafeInteger(end_time) ||
      end_time <= 0 || !Number.isFinite(new Date(end_time * 1000).getTime()) ||
      (pgn != null && typeof pgn !== 'string') ||
      (uuid != null && (typeof uuid !== 'string' || !uuidPattern.test(uuid)))) {
    throw invalidGame();
  }

  return {
    url,
    uuid: uuid?.toLowerCase(),
    pgn: pgn ?? undefined,
    rules,
    time_class,
    end_time,
    white: { username: whiteUsername },
    black: { username: blackUsername },
  };
}

function toEligibleGame(game: ChessComArchivedGame, player: string): NewGame | undefined {
  const { pgn, white, black } = game;
  if (game.rules !== 'chess' || !eligibleTimeClasses.has(game.time_class) || !pgn?.trim() ||
      (white.username !== player && black.username !== player)) return undefined;

  return {
    provider: 'chess.com',
    externalGameId: game.uuid ?? `url:${game.url}`,
    sourceUrl: game.url,
    pgn,
    whiteUsername: white.username,
    blackUsername: black.username,
    endedAt: new Date(game.end_time * 1000),
  };
}

export class ChessComClient {
  private readonly headers: Headers;
  private readonly requestTimeoutMs: number;
  private readonly deadlineMs: number;
  private readonly maxArchives: number;

  constructor(options: ChessComClientOptions, private readonly fetcher: typeof fetch = globalThis.fetch) {
    if (!options.userAgent.trim()) throw new RangeError('Chess.com User-Agent is required');
    this.headers = new Headers({ 'User-Agent': options.userAgent, Accept: 'application/json' });
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
    this.deadlineMs = options.deadlineMs ?? 15_000;
    this.maxArchives = options.maxArchives ?? 6;

    for (const [name, value] of Object.entries({
      requestTimeoutMs: this.requestTimeoutMs,
      deadlineMs: this.deadlineMs,
      maxArchives: this.maxArchives,
    })) {
      if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
        throw new RangeError(`Chess.com ${name} must be a positive integer no greater than 2147483647`);
      }
    }
  }

  async getArchiveMonths(username: string, deadline = AbortSignal.timeout(this.deadlineMs)): Promise<string[]> {
    const path = playerPath(username);
    const payload = await this.requestJson(`${path}/archives`, deadline, true);
    if (!isRecord(payload) || !Array.isArray(payload.archives)) {
      throw invalidResponse('Chess.com archive index must contain an archives array');
    }

    const months = new Set<string>();
    for (const entry of payload.archives) {
      const url = typeof entry === 'string' ? URL.parse(entry) : null;
      const month = url?.pathname.slice(path.length + 1);
      if (!url || url.origin !== apiOrigin || url.username || url.password || url.search || url.hash ||
          !url.pathname.toLowerCase().startsWith(`${path}/`) || !month || !monthPattern.test(month)) {
        throw invalidResponse('Chess.com archive index contains an invalid monthly archive URL');
      }
      months.add(month);
    }
    return [...months].sort().reverse();
  }

  async getMonthlyGames(
    username: string,
    month: string,
    deadline = AbortSignal.timeout(this.deadlineMs),
  ): Promise<ChessComArchivedGame[]> {
    if (!monthPattern.test(month)) throw new RangeError('Chess.com archive month must use YYYY/MM');
    const payload = await this.requestJson(`${playerPath(username)}/${month}`, deadline);
    if (!isRecord(payload) || !Array.isArray(payload.games)) {
      throw invalidResponse('Chess.com monthly archive must contain a games array');
    }
    return payload.games.map(parseGame);
  }

  async findLatestEligibleGame(username: string): Promise<LatestGameResult> {
    const player = normalizedUsername(username);
    if (!player) throw new RangeError('Invalid Chess.com username');
    const deadline = AbortSignal.timeout(this.deadlineMs);
    const months = await this.getArchiveMonths(player, deadline);

    for (const month of months.slice(0, this.maxArchives)) {
      const games = await this.getMonthlyGames(player, month, deadline);
      let latest: NewGame | undefined;
      for (const game of games) {
        const candidate = toEligibleGame(game, player);
        if (!candidate) continue;

        if (!latest || candidate.endedAt > latest.endedAt ||
            (+candidate.endedAt === +latest.endedAt && candidate.externalGameId < latest.externalGameId)) {
          latest = candidate;
        }
      }
      if (latest) return { kind: 'found', game: latest };
    }

    if (months.length > this.maxArchives) {
      throw new ChessComError('archive_scan_limit_reached', 'Chess.com archive scan limit reached');
    }
    return { kind: 'no_eligible_games' };
  }

  private async requestJson(path: string, deadline: AbortSignal, isArchiveIndex = false): Promise<unknown> {
    const requestTimeout = AbortSignal.timeout(this.requestTimeoutMs);
    const signal = AbortSignal.any([deadline, requestTimeout]);
    try {
      signal.throwIfAborted();
      const response = await this.fetcher(`${apiOrigin}${path}`, {
        headers: this.headers,
        redirect: 'manual',
        signal,
      });
      signal.throwIfAborted();

      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const { status } = response;
        if (status === 404 && isArchiveIndex) {
          throw new ChessComError('player_not_found', 'Chess.com player archive index was not found');
        }
        if (status === 429) throw new ChessComError('rate_limited', 'Chess.com rate limit reached');
        if (status >= 500) throw new ChessComError('upstream_server_error', `Chess.com returned HTTP ${status}`);
        throw new ChessComError('upstream_http_error', `Chess.com returned HTTP ${status}`);
      }

      const payload: unknown = await response.json();
      signal.throwIfAborted();
      return payload;
    } catch (error) {
      if (signal.aborted) {
        const message = deadline.aborted ? 'Chess.com overall deadline exceeded' : 'Chess.com request timed out';
        throw new ChessComError('request_timeout', message, { cause: error });
      }
      if (error instanceof ChessComError) throw error;
      if (error instanceof SyntaxError) throw invalidResponse('Chess.com returned invalid JSON', error);
      throw new ChessComError('network_error', 'Could not complete the Chess.com request', { cause: error });
    }
  }
}
