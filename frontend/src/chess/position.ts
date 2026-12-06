import { Chess, DEFAULT_POSITION, SQUARES } from 'chess.js';
import type { Move, Square } from 'chess.js';

export function square(value: string | null): Square | undefined {
  return SQUARES.find((square) => square === value);
}

export function readPosition(fen: string) {
  try {
    return new Chess(fen);
  } catch {
    return null;
  }
}

export function replay(pgn: string) {
  try {
    const chess = new Chess();
    chess.loadPgn(pgn);
    const moves = chess.history({ verbose: true });
    if (!moves.length) return null;
    return { start: moves[0]?.before ?? DEFAULT_POSITION, moves };
  } catch {
    return null;
  }
}

export function moveUci(move: Pick<Move, 'from' | 'to' | 'promotion'>) {
  return move.from + move.to + (move.promotion ?? '');
}
