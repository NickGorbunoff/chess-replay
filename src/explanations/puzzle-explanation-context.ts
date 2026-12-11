import {
  AnalyzerError,
  isUciMove,
  readEvaluation,
  readSettings,
  readTraining,
} from '../analysis/analysis-contract.js';
import type { PuzzlesRepository } from '../puzzles/puzzles.repository.js';
import type { ExplanationContext } from './explanation-provider.js';

type Source = NonNullable<Awaited<ReturnType<PuzzlesRepository['hintContext']>>>;

export function acceptedHintMove(puzzle: Source) {
  const move = puzzle.solution;
  if (
    !isUciMove(move) ||
    (puzzle.mistake.training !== null &&
      !readTraining(puzzle.mistake.training, puzzle.playedMove).accepted_moves.includes(move))
  ) {
    throw new AnalyzerError('invalid_analyzer_output');
  }
  return move;
}

export function puzzleExplanationContext(puzzle: Source, move: string): ExplanationContext {
  const { mistake } = puzzle;
  const training =
    mistake.training === null ? null : readTraining(mistake.training, puzzle.playedMove);
  const original = training?.lines.find((line) => line.move === puzzle.playedMove);
  const answer = training?.lines.find((line) => line.move === move);
  // Compare saved lines from the same search. Legacy scores only apply to the original best move.
  const legacyPair = !training && move === mistake.bestMove;
  const playedEvaluation =
    original?.evaluation ??
    (legacyPair && mistake.playedEvaluation !== null
      ? readEvaluation(mistake.playedEvaluation)
      : null);
  const solutionEvaluation =
    answer?.evaluation ??
    (legacyPair && mistake.bestEvaluation !== null ? readEvaluation(mistake.bestEvaluation) : null);
  const comparison =
    playedEvaluation?.kind === 'cp' && solutionEvaluation?.kind === 'cp'
      ? solutionEvaluation.value - playedEvaluation.value
      : null;
  let settings;
  try {
    settings = readSettings(mistake.analysis.settings, false);
  } catch {
    // Historical records may omit settings. Keep the saved move evidence usable.
    settings = null;
  }
  return {
    version: 1,
    fen: puzzle.initialFen,
    color: puzzle.color,
    played: {
      move: puzzle.playedMove,
      evaluation: playedEvaluation,
      variation: original?.variation ?? [puzzle.playedMove],
    },
    solution: {
      move,
      evaluation: solutionEvaluation,
      variation:
        answer?.variation ??
        (puzzle.principalVariation.length
          ? puzzle.principalVariation
          : legacyPair
            ? mistake.principalVariation
            : [move]),
    },
    centipawnLoss: legacyPair
      ? mistake.centipawnLoss
      : comparison === null
        ? null
        : Math.max(0, comparison),
    engineVersion: mistake.analysis.engineVersion,
    settings,
  };
}
