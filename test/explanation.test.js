import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DeterministicExplanationProvider } from '../dist/explanations/explanation-provider.js';
import {
  acceptedHintMove,
  puzzleExplanationContext,
} from '../dist/explanations/puzzle-explanation-context.js';

const cp = (value) => ({ kind: 'cp', value, winning: null });
const source = {
  color: 'BLACK',
  initialFen: 'fixture FEN',
  playedMove: 'g8f6',
  solution: 'g7g6',
  principalVariation: ['g7g6'],
  mistake: {
    training: {
      accepted_moves: ['h7h6', 'g7g6'],
      lines: [
        { move: 'h7h6', evaluation: cp(55), variation: ['h7h6'] },
        { move: 'g7g6', evaluation: cp(30), variation: ['g7g6', 'h5f3'] },
        { move: 'g8f6', evaluation: cp(-225), variation: ['g8f6'] },
      ],
    },
    bestMove: 'h7h6',
    bestEvaluation: cp(300),
    playedEvaluation: cp(-500),
    centipawnLoss: 800,
    principalVariation: ['h7h6'],
    analysis: { settings: {}, engineVersion: 'Stockfish fixture' },
  },
};

function fact(uci, san, overrides = {}) {
  return {
    uci,
    san,
    piece: 'pawn',
    origin: uci.slice(0, 2),
    destination: uci.slice(2, 4),
    capture: null,
    promotion: null,
    check: false,
    mate: false,
    castling: false,
    en_passant: false,
    material_change: 0,
    attackers: ['f3'],
    defenders: ['f2'],
    ...overrides,
  };
}

test('uses the stored accepted move and compares only matching saved evaluations', () => {
  const move = acceptedHintMove(source);
  assert.equal(move, 'g7g6');
  const context = puzzleExplanationContext(source, move);
  assert.equal(context.engineVersion, 'Stockfish fixture');
  assert.equal(context.color, 'BLACK');
  assert.equal(context.settings, null);
  assert.deepEqual(context.played.evaluation, cp(-225));
  assert.deepEqual(context.solution.evaluation, cp(30));
  assert.deepEqual(context.solution.variation, ['g7g6', 'h5f3']);
  assert.equal(context.centipawnLoss, 255);
  assert.throws(() => acceptedHintMove({ ...source, solution: 'a7a6' }), {
    code: 'invalid_analyzer_output',
  });
});

test('formats matching scores from Black’s perspective without inferring a tactic from attack geometry', async () => {
  const context = puzzleExplanationContext(source, source.solution);
  const raw = {
    version: 1,
    played: { moves: [fact('g8f6', 'Nf6')], truncated: false },
    solution: { moves: [fact('g7g6', 'g6'), fact('h5f3', 'Qf3')], truncated: false },
  };
  let released = 0;
  const provider = new DeterministicExplanationProvider(
    {
      puzzle: async ({ operation, color, solution_line }) => {
        assert.equal(operation, 'explain_facts');
        assert.equal(color, 'black');
        assert.deepEqual(solution_line, ['g7g6', 'h5f3']);
        return raw;
      },
    },
    {
      acquire: () => () => {
        released++;
      },
    },
  );
  const result = await provider.explain(context, new AbortController().signal);
  assert.equal(result.improvementCp, 255);
  assert.match(result.evaluation, /Black’s perspective.*-2\.25.*\+0\.30/);
  assert.deepEqual(result.observations, []);
  assert.match(result.limitations.join(' '), /do not establish/);
  assert.doesNotMatch(JSON.stringify(result), /fork|pin|hanging/);
  assert.equal(released, 1);

  raw.solution.moves[0].uci = 'h7h6';
  await assert.rejects(provider.explain(context, new AbortController().signal), {
    code: 'invalid_analyzer_output',
  });
  assert.equal(released, 2);
});

test('uses no fabricated comparison when a legacy accepted move has no matching engine line', async () => {
  const legacy = { ...source, mistake: { ...source.mistake, training: null } };
  const context = puzzleExplanationContext(legacy, acceptedHintMove(legacy));
  assert.equal(context.played.evaluation, null);
  assert.equal(context.solution.evaluation, null);
  const provider = new DeterministicExplanationProvider(
    {
      puzzle: async () => ({
        version: 1,
        played: { moves: [fact('g8f6', 'Nf6')], truncated: false },
        solution: { moves: [fact('g7g6', 'g6')], truncated: false },
      }),
    },
    { acquire: () => () => undefined },
  );
  const result = await provider.explain(context, new AbortController().signal);
  assert.equal(result.evaluation, null);
  assert.equal(result.improvementCp, null);
  assert.match(result.summary, /comparison is unavailable/);
  assert.match(result.limitations[0], /No saved continuation/);
});
