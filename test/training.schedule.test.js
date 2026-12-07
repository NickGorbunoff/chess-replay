import assert from 'node:assert/strict';
import { test } from 'node:test';
import { reviewStatus, schedule } from '../dist/training/schedule.js';

test('new position advances through the 1, 3, 7 day cycles and becomes mastered', () => {
  const initial = new Date('2026-03-28T23:59:59.999Z');
  assert.equal(reviewStatus(null, initial), 'new');
  const first = schedule(null, 'CORRECT', initial);
  assert.equal(first.stage, 1);
  assert.equal(first.nextReviewAt.toISOString(), '2026-03-29T23:59:59.999Z');
  const before = new Date(+first.nextReviewAt - 1);
  assert.equal(reviewStatus(first, before), 'scheduled');
  assert.equal(schedule(first, 'CORRECT', before), null);
  assert.equal(schedule(first, 'CORRECT', initial), null);
  assert.equal(reviewStatus(first, first.nextReviewAt), 'due');
  const after = new Date(+first.nextReviewAt + 1);
  assert.equal(reviewStatus(first, after), 'due');
  const second = schedule(first, 'CORRECT', after);
  assert.equal(second.stage, 2);
  assert.equal(second.nextReviewAt.toISOString(), '2026-04-02T00:00:00.000Z');
  const third = schedule(second, 'CORRECT', second.nextReviewAt);
  assert.equal(third.stage, 3);
  assert.equal(third.nextReviewAt.toISOString(), '2026-04-09T00:00:00.000Z');
  const mastered = schedule(third, 'CORRECT', third.nextReviewAt);
  assert.equal(mastered.stage, 4);
  assert.equal(mastered.nextReviewAt, null);
  assert.equal(reviewStatus(mastered, third.nextReviewAt), 'mastered');
  assert.equal(schedule(mastered, 'CORRECT', third.nextReviewAt), null);
});

test('wrong moves reset the interval and unrated moves leave existing state unchanged', () => {
  const now = new Date('2026-12-31T23:59:00Z');
  const state = { stage: 3, nextReviewAt: now, lastReviewedAt: new Date(+now - 1000) };
  assert.deepEqual(schedule(state, 'UNRATED', now), state);
  assert.deepEqual(schedule(null, 'UNRATED', now), { stage: 0, nextReviewAt: now, lastReviewedAt: null });
  const reset = schedule(state, 'INCORRECT', now);
  assert.deepEqual(reset, { stage: 0, nextReviewAt: now, lastReviewedAt: now });
  const solved = schedule(reset, 'CORRECT', now);
  assert.equal(solved.stage, 1);
  assert.equal(solved.nextReviewAt.toISOString(), '2027-01-01T23:59:00.000Z');
});
