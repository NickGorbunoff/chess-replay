import { Injectable } from '@nestjs/common';
import { AnalyzerError, isUciMove, type Evaluation } from '../analysis/analysis-contract.js';
import { AnalysisSlots } from '../analysis/analysis-slots.js';
import { PythonAnalyzer } from '../analysis/python-analyzer.js';
import { isRecord, puzzleVersion } from '../puzzles/puzzle-contract.js';
import { PuzzleError } from '../puzzles/puzzles.service.js';

interface EngineLine {
  move: string;
  evaluation: Evaluation | null;
  variation: string[];
}

export interface ExplanationContext {
  version: 1;
  fen: string;
  color: 'WHITE' | 'BLACK';
  played: EngineLine;
  solution: EngineLine;
  centipawnLoss: number | null;
  engineVersion: string | null;
  settings: Record<string, number> | null;
}

interface ChessMove {
  uci: string;
  san: string;
}

export interface ChessExplanation {
  version: 1;
  provider: 'deterministic-v1';
  summary: string;
  perspective: ExplanationContext['color'];
  played: ChessMove & { evaluation: Evaluation | null };
  solution: ChessMove & { evaluation: Evaluation | null };
  evaluation: string | null;
  improvementCp: number | null;
  observations: string[];
  continuation: ChessMove[];
  takeaway: string | null;
  limitations: string[];
}

export interface ExplanationProvider {
  explain(context: ExplanationContext, signal: AbortSignal): Promise<ChessExplanation>;
}

export const explanationProvider = Symbol('ExplanationProvider');

const pieces = ['pawn', 'knight', 'bishop', 'rook', 'queen', 'king'];
const flags = ['check', 'mate', 'castling', 'en_passant'] as const;
const squarePattern = /^[a-h][1-8]$/;

function invalid(): never {
  throw new AnalyzerError('invalid_analyzer_output');
}

function readMove(value: unknown, expected: string) {
  if (
    !isRecord(value) ||
    value.uci !== expected ||
    !isUciMove(value.uci) ||
    typeof value.san !== 'string' ||
    value.san.length < 1 ||
    value.san.length > 12 ||
    typeof value.piece !== 'string' ||
    !pieces.includes(value.piece) ||
    value.origin !== expected.slice(0, 2) ||
    value.destination !== expected.slice(2, 4) ||
    (value.capture !== null &&
      (typeof value.capture !== 'string' || !pieces.includes(value.capture))) ||
    (value.promotion !== null &&
      (typeof value.promotion !== 'string' || !pieces.slice(1, 5).includes(value.promotion))) ||
    flags.some((flag) => typeof value[flag] !== 'boolean') ||
    typeof value.material_change !== 'number' ||
    !Number.isInteger(value.material_change) ||
    ![value.attackers, value.defenders].every(
      (squares) =>
        Array.isArray(squares) &&
        squares.length <= 16 &&
        squares.every(
          (square: unknown) => typeof square === 'string' && squarePattern.test(square),
        ),
    )
  )
    invalid();
  return {
    uci: value.uci,
    san: value.san,
    piece: value.piece,
    capture: value.capture,
    promotion: value.promotion,
    check: value.check === true,
    mate: value.mate === true,
    castling: value.castling === true,
    enPassant: value.en_passant === true,
    materialChange: value.material_change,
  };
}

function readLine(value: unknown, sequence: string[]) {
  if (
    !isRecord(value) ||
    typeof value.truncated !== 'boolean' ||
    !Array.isArray(value.moves) ||
    !value.moves.length ||
    value.moves.length > Math.min(8, sequence.length) ||
    value.truncated !== (value.moves.length !== sequence.length)
  )
    invalid();
  return {
    moves: value.moves.map((move: unknown, index) => {
      const expected = sequence[index];
      if (expected === undefined) invalid();
      return readMove(move, expected);
    }),
    truncated: value.truncated,
  };
}

function sequence({ move, variation }: EngineLine) {
  return variation[0] === move ? variation.slice(0, 64) : [move];
}

function moveLabel({ uci, san }: ChessMove) {
  return { uci, san };
}

function evaluationLabel(value: Evaluation) {
  if (value.kind === 'cp') {
    return `${value.value > 0 ? '+' : ''}${(value.value / 100).toFixed(2)}`;
  }
  if (value.value === 0) return value.winning ? 'checkmate delivered' : 'checkmated';
  return value.winning
    ? `can force mate in ${Math.abs(value.value)}`
    : `faces forced mate in ${Math.abs(value.value)}`;
}

function describeMove(move: ReturnType<typeof readMove>) {
  const events: string[] = [];
  if (move.capture) events.push(`captures a ${move.capture}${move.enPassant ? ' en passant' : ''}`);
  if (move.castling) events.push('castles');
  if (move.promotion) events.push(`promotes to a ${move.promotion}`);
  if (move.mate) events.push('delivers checkmate');
  else if (move.check) events.push('gives check');
  if (!events.length) return null;
  const change = move.materialChange
    ? ` Material balance for the mover changes by +${move.materialChange} points.`
    : '';
  return `${move.san} ${events.join(' and ')}.${change}`;
}

@Injectable()
export class DeterministicExplanationProvider implements ExplanationProvider {
  constructor(
    private readonly analyzer: PythonAnalyzer,
    private readonly slots: AnalysisSlots,
  ) {}

  async explain(context: ExplanationContext, signal: AbortSignal): Promise<ChessExplanation> {
    const release = this.slots.acquire();
    if (!release) throw new PuzzleError('analysis_capacity_reached');
    const playedLine = sequence(context.played);
    const solutionLine = sequence(context.solution);
    try {
      const raw = await this.analyzer.puzzle(
        {
          operation: 'explain_facts',
          version: puzzleVersion,
          fen: context.fen,
          color: context.color.toLowerCase(),
          played_line: playedLine,
          solution_line: solutionLine,
        },
        signal,
      );
      if (!isRecord(raw) || raw.version !== 1) invalid();
      const played = readLine(raw.played, playedLine);
      const solution = readLine(raw.solution, solutionLine);
      const playedMove = played.moves[0];
      const bestMove = solution.moves[0];
      if (!playedMove || !bestMove) invalid();
      const reply = played.moves[1];
      const a = context.played.evaluation;
      const b = context.solution.evaluation;
      const side = context.color === 'WHITE' ? 'White' : 'Black';
      const observations = [
        describeMove(playedMove),
        describeMove(bestMove),
        reply?.capture
          ? `In the saved line after ${playedMove.san}, ${reply.san} captures your ${reply.capture}.`
          : null,
      ].filter((item) => item !== null);
      const improvementCp = a?.kind === 'cp' && b?.kind === 'cp' ? b.value - a.value : null;
      const summary = bestMove.mate
        ? `${bestMove.san} delivers checkmate immediately.`
        : a && b
          ? `Stockfish prefers the accepted alternative ${bestMove.san} to ${playedMove.san}.`
          : `${bestMove.san} is an accepted solution. A full engine comparison is unavailable.`;
      const limitations: string[] = [];
      if (played.truncated || solution.truncated)
        limitations.push(
          'Only the verifiable portion of each saved line, up to eight half-moves, is shown.',
        );
      if (solutionLine.length === 1)
        limitations.push('No saved continuation is available beyond the recommended move.');
      if (!bestMove.mate)
        limitations.push(
          'The saved evaluation and move facts do not establish the full tactical or positional reason.',
        );
      return {
        version: 1,
        provider: 'deterministic-v1',
        summary,
        perspective: context.color,
        played: { ...moveLabel(playedMove), evaluation: a },
        solution: { ...moveLabel(bestMove), evaluation: b },
        evaluation:
          a && b
            ? `From ${side}’s perspective: ${evaluationLabel(a)} after ${playedMove.san}; ${evaluationLabel(b)} after ${bestMove.san}.`
            : null,
        improvementCp,
        observations,
        continuation: solution.moves.map(moveLabel),
        takeaway: bestMove.mate
          ? 'Check whether you can end the game immediately before considering quieter moves.'
          : null,
        limitations,
      };
    } catch (error) {
      if (error instanceof AnalyzerError) {
        throw new PuzzleError(
          error.code === 'invalid_pgn' ? 'invalid_analyzer_output' : error.code,
          { cause: error },
        );
      }
      throw error;
    } finally {
      release();
    }
  }
}
