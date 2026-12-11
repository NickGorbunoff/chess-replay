const dayMs = 86_400_000;
const intervals = [1, 3, 7] as const;

export type Outcome = 'CORRECT' | 'INCORRECT' | 'UNRATED';
export type HintLevel = 1 | 2 | 3;
export const initialCycleKey = '00000000-0000-0000-0000-000000000000';

export interface ReviewState {
  stage: number;
  nextReviewAt: Date | null;
  lastReviewedAt: Date | null;
}

export function reviewStatus(state: ReviewState | null, now: Date) {
  if (!state) return 'new';
  if (!state.nextReviewAt) return 'mastered';
  return state.nextReviewAt <= now ? 'due' : 'scheduled';
}

export function schedule(
  state: ReviewState | null,
  outcome: Outcome,
  now: Date,
  hintLevel = 0,
): ReviewState | null {
  const status = reviewStatus(state, now);
  if (status === 'mastered' || status === 'scheduled') return null;
  const current = state ?? { stage: 0, nextReviewAt: now, lastReviewedAt: null };
  if (outcome === 'UNRATED') return current;
  if (outcome === 'INCORRECT') return { stage: 0, nextReviewAt: now, lastReviewedAt: now };
  if (hintLevel > 0) {
    return {
      stage: hintLevel === 1 ? current.stage : 0,
      nextReviewAt: new Date(+now + dayMs),
      lastReviewedAt: now,
    };
  }
  const interval = intervals[current.stage];
  return {
    stage: current.stage + 1,
    lastReviewedAt: now,
    nextReviewAt: interval === undefined ? null : new Date(+now + interval * dayMs),
  };
}
