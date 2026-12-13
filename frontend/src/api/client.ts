import { z } from 'zod';
import * as contract from './contracts';

const base = import.meta.env.VITE_API_BASE_URL || '/api';

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly progress?: unknown,
  ) {
    super(message);
    this.name = 'ApiError';
  }
}

async function request<T>(
  path: string,
  schema: z.ZodType<T>,
  signal: AbortSignal,
  body?: object,
  timeoutMs = 30_000,
): Promise<T> {
  const deadline = AbortSignal.timeout(timeoutMs);
  const combined = AbortSignal.any([signal, deadline]);
  let response: Response;
  let data: unknown;
  try {
    response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      signal: combined,
    });
    try {
      data = await response.json();
    } catch (error) {
      if (combined.aborted) throw error;
    }
  } catch (error) {
    if (signal.aborted) throw error;
    if (deadline.aborted)
      throw new ApiError(504, 'client_timeout', 'The request took too long. You can try again.');
    throw new ApiError(
      0,
      'network_error',
      'Could not reach ChessReplay. Check that the backend is running.',
    );
  }
  if (!response.ok) {
    const failure = contract.apiError.safeParse(data);
    throw new ApiError(
      response.status,
      failure.data?.code ?? 'http_error',
      failure.data?.message ?? `The server returned HTTP ${response.status}.`,
      failure.data?.progress,
    );
  }
  const parsed = schema.safeParse(data);
  if (!parsed.success)
    throw new ApiError(502, 'invalid_response', 'ChessReplay returned an unexpected response.');
  return parsed.data;
}

function paged(path: string, username: string, limit: number, cursor?: string) {
  const query = new URLSearchParams({ username, limit: String(limit) });
  if (cursor) query.set('cursor', cursor);
  return `${path}?${query}`;
}

function trainingPage(path: string, learnerId: string, cursor?: string) {
  const query = new URLSearchParams({ learnerId, limit: '12' });
  if (cursor) query.set('cursor', cursor);
  return `${path}?${query}`;
}

export const api = {
  dashboardSummary: (username: string, signal: AbortSignal) =>
    request(
      `/dashboard/summary?${new URLSearchParams({ username })}`,
      contract.dashboardSummary,
      signal,
    ),
  learner: (browserId: string, username: string, signal: AbortSignal) =>
    request('/learners', contract.learner, signal, { browserId, username }),
  trainingQueue: (learnerId: string, signal: AbortSignal, cursor?: string) =>
    request(trainingPage('/training/queue', learnerId, cursor), contract.trainingQueue, signal),
  trainingProgress: (learnerId: string, signal: AbortSignal) =>
    request(
      `/training/progress?${new URLSearchParams({ learnerId })}`,
      contract.trainingProgress,
      signal,
    ),
  trainingHistory: (learnerId: string, signal: AbortSignal, cursor?: string) =>
    request(trainingPage('/training/history', learnerId, cursor), contract.trainingHistory, signal),
  trainingHint: (
    puzzleId: string,
    learnerId: string,
    target: { level: contract.HintLevel; cycleId: string | null } | { level: 3; attemptId: string },
    signal: AbortSignal,
  ) =>
    request(
      `/training/puzzles/${encodeURIComponent(puzzleId)}/hints`,
      contract.trainingHint,
      signal,
      { learnerId, ...target },
    ),
  trainingAttempt: (
    body: {
      learnerId: string;
      puzzleId: string;
      cycleId: string | null;
      idempotencyKey: string;
      move: string;
    },
    signal: AbortSignal,
  ) => request('/training/attempts', contract.trainingAttempt, signal, body),
  importGames: (username: string, signal: AbortSignal) =>
    request('/games/import', contract.imported, signal, { username, limit: 20 }),
  games: (username: string, limit: number, signal: AbortSignal, cursor?: string) =>
    request(paged('/games', username, limit, cursor), contract.gamePage, signal),
  game: (id: string, signal: AbortSignal) =>
    request(`/games/${encodeURIComponent(id)}`, contract.gameDetails, signal),
  analyses: (id: string, signal: AbortSignal) =>
    request(`/games/${encodeURIComponent(id)}/analyses`, z.array(contract.analysisSummary), signal),
  analysis: (id: string, signal: AbortSignal) =>
    request(`/analyses/${encodeURIComponent(id)}`, contract.analysisDetails, signal),
  analyze: (id: string, scope: 'white' | 'black' | 'both', signal: AbortSignal) =>
    request(`/games/${encodeURIComponent(id)}/analyze`, contract.analysisRun, signal, { scope }),
  retryAnalysis: (id: string, signal: AbortSignal) =>
    request(`/analyses/${encodeURIComponent(id)}/retry`, contract.acceptedRetry, signal, {}),
  generate: (id: string, signal: AbortSignal) =>
    request(`/analyses/${encodeURIComponent(id)}/puzzles/generate`, contract.generation, signal, {
      all: true,
    }),
  generations: (id: string, signal: AbortSignal) =>
    request(`/analyses/${encodeURIComponent(id)}/puzzle-generations`, contract.generations, signal),
  generation: (id: string, signal: AbortSignal) =>
    request(`/puzzle-generations/${encodeURIComponent(id)}`, contract.generation, signal),
  retryGeneration: (id: string, signal: AbortSignal) =>
    request(
      `/puzzle-generations/${encodeURIComponent(id)}/retry`,
      contract.acceptedRetry,
      signal,
      {},
    ),
  puzzles: (
    username: string,
    limit: number,
    signal: AbortSignal,
    cursor?: string,
    reviewOnly = false,
  ) =>
    request(
      paged('/puzzles', username, limit, cursor) + (reviewOnly ? '&mode=review' : ''),
      contract.puzzlePage,
      signal,
    ),
  review: (id: string, signal: AbortSignal) =>
    request(`/puzzles/${encodeURIComponent(id)}/review`, contract.exerciseReview, signal),
  checkMove: (id: string, move: string, signal: AbortSignal) =>
    request(`/puzzles/${encodeURIComponent(id)}/check`, contract.checked, signal, { move }),
};

export function describeError(error: unknown): string {
  return error instanceof ApiError ? error.message : 'Something went wrong. Please try again.';
}
