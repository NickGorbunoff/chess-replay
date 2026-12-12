import { addAbortListener } from 'node:events';
import { maxPgnBytes } from '../game-limits.js';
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
  maxIndexBytes?: number;
  maxArchiveBytes?: number;
  maxPgnBytes?: number;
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
  constructor(
    readonly code: ChessComErrorCode,
    message: string,
    options?: ErrorOptions,
  ) {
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
  end_time?: number;
  white: { username: string };
  black: { username: string };
}

export type LatestGameResult = { kind: 'found'; game: NewGame } | { kind: 'no_eligible_games' };
export type ArchiveScanStatus = 'complete' | 'archive_limit_reached' | 'deadline_reached';

export interface RecentGamesResult {
  games: (NewGame & { aliases?: string[] })[];
  scanStatus: ArchiveScanStatus;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function normalizeChessComUsername(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const name = value.trim().toLowerCase();
  return /^[a-z0-9_-]+$/.test(name) ? name : undefined;
}

function playerPath(username: string): string {
  const name = normalizeChessComUsername(username);
  if (!name) throw new RangeError('Invalid Chess.com username');
  return `/pub/player/${name}/games`;
}

function invalidResponse(message: string, cause?: unknown): ChessComError {
  return new ChessComError('invalid_upstream_response', message, { cause });
}

async function boundedJson(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<unknown> {
  if (!response.body) throw invalidResponse('Chess.com returned an empty response');
  const reader = response.body.getReader();
  let subscription: ReturnType<typeof addAbortListener> | undefined;
  const aborted = new Promise<never>((_, reject) => {
    subscription = addAbortListener(signal, () => reject(signal.reason));
  });
  async function read() {
    let buffer = Buffer.alloc(0);
    let bytes = 0;
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      const required = bytes + value.byteLength;
      if (required > maxBytes) throw invalidResponse('Chess.com response exceeded the size limit');
      if (required > buffer.length) {
        const capacity = Math.min(maxBytes, Math.max(required, 8_192, buffer.length * 2));
        const grown = Buffer.alloc(capacity);
        buffer.copy(grown, 0, 0, bytes);
        buffer = grown;
      }
      buffer.set(value, bytes);
      bytes = required;
    }
    const payload: unknown = JSON.parse(new TextDecoder().decode(buffer.subarray(0, bytes)));
    return payload;
  }
  try {
    return await Promise.race([read(), aborted]);
  } catch (error) {
    try {
      await Promise.race([reader.cancel(), aborted]);
    } catch (cause) {
      if (error instanceof ChessComError)
        throw new ChessComError(error.code, error.message, { cause });
      throw new AggregateError([error, cause], 'Could not discard the Chess.com response', {
        cause,
      });
    }
    throw error;
  } finally {
    subscription?.[Symbol.dispose]();
    reader.releaseLock();
  }
}

function canonicalGameUrl(value: unknown): string | undefined {
  const url = typeof value === 'string' ? URL.parse(value) : null;
  if (
    !url ||
    !['https:', 'http:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.port ||
    !['www.chess.com', 'chess.com'].includes(url.hostname)
  ) {
    return undefined;
  }

  const path = url.pathname.replace(/\/+$/, '').replace(/^\/live\/game\//, '/game/live/');
  return path ? `https://www.chess.com${path}` : undefined;
}

function parseGame(value: unknown, index: number): ChessComArchivedGame {
  const invalidGame = () =>
    invalidResponse(`Chess.com monthly archive has an invalid game at index ${index}`);
  if (!isRecord(value)) throw invalidGame();

  const { uuid, pgn, rules, time_class, end_time, white, black } = value;
  const url = canonicalGameUrl(value.url);
  const whiteUsername = normalizeChessComUsername(isRecord(white) ? white.username : undefined);
  const blackUsername = normalizeChessComUsername(isRecord(black) ? black.username : undefined);
  if (
    !url ||
    !whiteUsername ||
    !blackUsername ||
    typeof rules !== 'string' ||
    !rules.trim() ||
    typeof time_class !== 'string' ||
    !time_class.trim() ||
    (end_time != null &&
      (typeof end_time !== 'number' ||
        !Number.isSafeInteger(end_time) ||
        end_time < 0 ||
        !Number.isFinite(new Date(end_time * 1000).getTime()))) ||
    (pgn != null && typeof pgn !== 'string') ||
    (uuid != null && (typeof uuid !== 'string' || !uuidPattern.test(uuid)))
  ) {
    throw invalidGame();
  }

  return {
    url,
    ...(uuid != null && { uuid: uuid.toLowerCase() }),
    ...(pgn != null && { pgn }),
    rules,
    time_class,
    ...(end_time != null && { end_time }),
    white: { username: whiteUsername },
    black: { username: blackUsername },
  };
}

function hasCompletedResult(pgn: string): boolean {
  const declaredResults = new Set<string>();
  // Strip PGN tags and comments to inspect only the terminal movetext marker.
  const movetext = pgn
    .replace(
      /\[([a-zA-Z0-9_]+)[ \t]+"((?:[^"\\\r\n]|\\.)*)"[ \t]*\]|\{[^}]*\}|;[^\r\n]*|^%[^\r\n]*/gm,
      (_, tag: string | undefined, value: string | undefined) => {
        if (tag === 'Result' && value !== undefined) declaredResults.add(value);
        return ' ';
      },
    )
    .trim();
  const result = /\s(1-0|0-1|1\/2-1\/2)$/.exec(movetext)?.[1];
  return (
    result !== undefined &&
    !movetext.includes('{') &&
    (declaredResults.size === 0 || (declaredResults.size === 1 && declaredResults.has(result)))
  );
}

function toEligibleGame(game: ChessComArchivedGame, player: string): NewGame | undefined {
  const { pgn, white, black, end_time: endedAt } = game;
  if (
    game.rules !== 'chess' ||
    !eligibleTimeClasses.has(game.time_class) ||
    !endedAt ||
    !pgn ||
    !hasCompletedResult(pgn) ||
    (white.username !== player && black.username !== player)
  )
    return undefined;

  return {
    provider: 'chess.com',
    externalGameId: game.uuid ?? `url:${game.url}`,
    sourceUrl: game.url,
    pgn,
    whiteUsername: white.username,
    blackUsername: black.username,
    endedAt: new Date(endedAt * 1000),
  };
}

export class ChessComClient {
  private readonly headers: Headers;
  private readonly requestTimeoutMs: number;
  private readonly deadlineMs: number;
  private readonly maxArchives: number;
  private readonly maxIndexBytes: number;
  private readonly maxArchiveBytes: number;
  private readonly maxPgnBytes: number;
  private requestQueue = Promise.resolve();

  constructor(
    options: ChessComClientOptions,
    private readonly fetcher: typeof fetch = globalThis.fetch,
  ) {
    if (!options.userAgent.trim()) throw new RangeError('Chess.com User-Agent is required');
    this.headers = new Headers({ 'User-Agent': options.userAgent, Accept: 'application/json' });
    this.requestTimeoutMs = options.requestTimeoutMs ?? 5_000;
    this.deadlineMs = options.deadlineMs ?? 15_000;
    this.maxArchives = options.maxArchives ?? 6;
    this.maxIndexBytes = options.maxIndexBytes ?? 256 * 1024;
    this.maxArchiveBytes = options.maxArchiveBytes ?? 32 * 1024 * 1024;
    this.maxPgnBytes = options.maxPgnBytes ?? maxPgnBytes;

    for (const [name, value] of Object.entries({
      requestTimeoutMs: this.requestTimeoutMs,
      deadlineMs: this.deadlineMs,
      maxArchives: this.maxArchives,
      maxIndexBytes: this.maxIndexBytes,
      maxArchiveBytes: this.maxArchiveBytes,
      maxPgnBytes: this.maxPgnBytes,
    })) {
      if (!Number.isInteger(value) || value < 1 || value > 2_147_483_647) {
        throw new RangeError(
          `Chess.com ${name} must be a positive integer no greater than 2147483647`,
        );
      }
    }
  }

  async getArchiveMonths(
    username: string,
    deadline = AbortSignal.timeout(this.deadlineMs),
  ): Promise<string[]> {
    const path = playerPath(username);
    const payload = await this.requestJson(`${path}/archives`, deadline, true);
    if (!isRecord(payload) || !Array.isArray(payload.archives)) {
      throw invalidResponse('Chess.com archive index must contain an archives array');
    }

    const months = new Set<string>();
    for (const entry of payload.archives) {
      const url = typeof entry === 'string' ? URL.parse(entry) : null;
      const month = url?.pathname.slice(path.length + 1);
      if (
        !url ||
        url.origin !== apiOrigin ||
        url.username ||
        url.password ||
        url.search ||
        url.hash ||
        !url.pathname.toLowerCase().startsWith(`${path}/`) ||
        !month ||
        !monthPattern.test(month)
      ) {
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
    return payload.games.map((value: unknown, index) => {
      const game = parseGame(value, index);
      if (game.pgn !== undefined && Buffer.byteLength(game.pgn, 'utf8') > this.maxPgnBytes)
        throw invalidResponse('Chess.com PGN exceeded the size limit');
      return game;
    });
  }

  async findLatestEligibleGame(username: string): Promise<LatestGameResult> {
    const {
      games: [game],
      scanStatus,
    } = await this.findRecentEligibleGames(username, 1);
    if (game) return { kind: 'found', game };
    if (scanStatus === 'deadline_reached') {
      throw new ChessComError('request_timeout', 'Chess.com overall deadline exceeded');
    }
    if (scanStatus === 'archive_limit_reached') {
      throw new ChessComError('archive_scan_limit_reached', 'Chess.com archive scan limit reached');
    }
    return { kind: 'no_eligible_games' };
  }

  async findRecentEligibleGames(username: string, limit: number): Promise<RecentGamesResult> {
    const player = normalizeChessComUsername(username);
    if (!player) throw new RangeError('Invalid Chess.com username');
    if (!Number.isInteger(limit) || limit < 1 || limit > 20) {
      throw new RangeError('Chess.com game limit must be an integer from 1 to 20');
    }

    const deadline = AbortSignal.timeout(this.deadlineMs);
    const months = await this.getArchiveMonths(player, deadline);
    const games: RecentGamesResult['games'] = [];

    for (const month of months.slice(0, this.maxArchives)) {
      let archive;
      try {
        archive = await this.getMonthlyGames(player, month, deadline);
      } catch (error) {
        if (
          deadline.aborted &&
          error instanceof ChessComError &&
          error.code === 'request_timeout'
        ) {
          return { games, scanStatus: 'deadline_reached' };
        }
        throw error;
      }

      const candidates = archive.flatMap((game) => toEligibleGame(game, player) ?? []);
      const uuidByUrl = new Map<string, string>();
      const urlsByUuid = new Map<string, Set<string>>();
      for (const { url, uuid } of archive) {
        if (!uuid) continue;
        const knownUuid = uuidByUrl.get(url);
        if (knownUuid && knownUuid !== uuid) {
          throw invalidResponse('Chess.com returned conflicting UUIDs for one game URL');
        }
        uuidByUrl.set(url, uuid);
        const urls = urlsByUuid.get(uuid) ?? new Set<string>();
        urls.add(url);
        urlsByUuid.set(uuid, urls);
      }
      for (const game of candidates) {
        game.externalGameId = uuidByUrl.get(game.sourceUrl) ?? game.externalGameId;
      }
      candidates.sort((a, b) => {
        const byEndTime = b.endedAt.getTime() - a.endedAt.getTime();
        if (byEndTime) return byEndTime;
        if (a.externalGameId !== b.externalGameId)
          return a.externalGameId < b.externalGameId ? -1 : 1;
        return a.sourceUrl < b.sourceUrl ? -1 : Number(a.sourceUrl !== b.sourceUrl);
      });
      for (const game of candidates) {
        const sameUrl = games.find(
          (selected) =>
            selected.sourceUrl === game.sourceUrl || selected.aliases?.includes(game.sourceUrl),
        );
        const sameId = games.find((selected) => selected.externalGameId === game.externalGameId);
        if (
          sameUrl &&
          sameUrl.externalGameId !== game.externalGameId &&
          !game.externalGameId.startsWith('url:')
        ) {
          if (!sameUrl.externalGameId.startsWith('url:')) {
            throw invalidResponse('Chess.com returned conflicting UUIDs for one game URL');
          }
          if (!sameId) sameUrl.externalGameId = game.externalGameId;
        }
        if (sameUrl || sameId) continue;
        games.push(game);
        if (games.length === limit) break;
      }
      for (const game of games) {
        const urls = urlsByUuid.get(game.externalGameId);
        if (!urls) continue;
        const aliases = [...new Set([...(game.aliases ?? []), ...urls])]
          .filter((url) => url !== game.sourceUrl)
          .sort();
        if (aliases.length) game.aliases = aliases;
      }
      if (games.length === limit) return { games, scanStatus: 'complete' };
    }

    return {
      games,
      scanStatus: months.length > this.maxArchives ? 'archive_limit_reached' : 'complete',
    };
  }

  private async requestJson(
    path: string,
    deadline: AbortSignal,
    isArchiveIndex = false,
  ): Promise<unknown> {
    const request = this.requestQueue.then(() => this.fetchJson(path, deadline, isArchiveIndex));
    // Keep the sequencing gate usable. The caller still receives this request's rejection.
    this.requestQueue = Promise.allSettled([request]).then(() => undefined);

    // The operation can expire while queued. The queued job checks the same signal before fetching.
    const deadlineError = () =>
      new ChessComError('request_timeout', 'Chess.com overall deadline exceeded');
    let subscription: ReturnType<typeof addAbortListener> | undefined;
    const expiration = new Promise<never>((_, reject) => {
      subscription = addAbortListener(deadline, () => reject(deadlineError()));
    });
    try {
      return await Promise.race([request, expiration]);
    } finally {
      subscription?.[Symbol.dispose]();
    }
  }

  private async fetchJson(
    path: string,
    deadline: AbortSignal,
    isArchiveIndex: boolean,
  ): Promise<unknown> {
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
        // Keep the HTTP classification even if discarding the body fails.
        const cause = await response.body?.cancel().catch((error: unknown) => error);
        const { status } = response;
        if (status === 404 && isArchiveIndex) {
          throw new ChessComError(
            'player_not_found',
            'Chess.com player archive index was not found',
            { cause },
          );
        }
        if (status === 429)
          throw new ChessComError('rate_limited', 'Chess.com rate limit reached', { cause });
        if (status >= 500)
          throw new ChessComError('upstream_server_error', `Chess.com returned HTTP ${status}`, {
            cause,
          });
        throw new ChessComError('upstream_http_error', `Chess.com returned HTTP ${status}`, {
          cause,
        });
      }

      const payload = await boundedJson(
        response,
        isArchiveIndex ? this.maxIndexBytes : this.maxArchiveBytes,
        signal,
      );
      signal.throwIfAborted();
      return payload;
    } catch (error) {
      if (signal.aborted) {
        const message = deadline.aborted
          ? 'Chess.com overall deadline exceeded'
          : 'Chess.com request timed out';
        throw new ChessComError('request_timeout', message, { cause: error });
      }
      if (error instanceof ChessComError) throw error;
      if (error instanceof SyntaxError)
        throw invalidResponse('Chess.com returned invalid JSON', error);
      throw new ChessComError('network_error', 'Could not complete the Chess.com request', {
        cause: error,
      });
    }
  }
}
