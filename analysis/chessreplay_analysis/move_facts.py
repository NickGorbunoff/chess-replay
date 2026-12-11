from dataclasses import dataclass

import chess

from .pgn import InputError

MAX_PLIES = 8
VALUES = {
    chess.PAWN: 1,
    chess.KNIGHT: 3,
    chess.BISHOP: 3,
    chess.ROOK: 5,
    chess.QUEEN: 9,
}


@dataclass(frozen=True)
class MoveFact:
    uci: str
    san: str
    piece: str
    origin: str
    destination: str
    capture: str | None
    promotion: str | None
    check: bool
    mate: bool
    castling: bool
    en_passant: bool
    material_change: int
    attackers: tuple[str, ...]
    defenders: tuple[str, ...]


@dataclass(frozen=True)
class LineFacts:
    moves: tuple[MoveFact, ...]
    truncated: bool


@dataclass(frozen=True)
class PositionFacts:
    played: LineFacts
    solution: LineFacts
    version: int = 1


def material(board: chess.Board, color: chess.Color) -> int:
    return sum(
        value * (len(board.pieces(piece, color)) - len(board.pieces(piece, not color)))
        for piece, value in VALUES.items()
    )


def line_facts(initial: chess.Board, sequence: list[str]) -> LineFacts:
    board = initial.copy(stack=False)
    facts: list[MoveFact] = []
    for uci in sequence[:MAX_PLIES]:
        try:
            move = board.parse_uci(uci)
        except ValueError:
            break
        if not move:
            break
        piece = board.piece_at(move.from_square)
        if piece is None:
            break
        mover = board.turn
        en_passant = board.is_en_passant(move)
        captured = board.piece_at(move.to_square)
        capture = (
            "pawn" if en_passant else chess.piece_name(captured.piece_type) if captured else None
        )
        castling = board.is_castling(move)
        san = board.san(move)
        before = material(board, mover)
        board.push(move)
        facts.append(
            MoveFact(
                move.uci(),
                san,
                chess.piece_name(piece.piece_type),
                chess.square_name(move.from_square),
                chess.square_name(move.to_square),
                capture,
                chess.piece_name(move.promotion) if move.promotion else None,
                board.is_check(),
                board.is_checkmate(),
                castling,
                en_passant,
                material(board, mover) - before,
                tuple(map(chess.square_name, board.attackers(not mover, move.to_square))),
                tuple(map(chess.square_name, board.attackers(mover, move.to_square))),
            )
        )
    return LineFacts(tuple(facts), len(facts) != len(sequence))


def _sequence(value: object) -> list[str]:
    if not isinstance(value, list) or not 1 <= len(value) <= 64:
        raise InputError("Expected a sequence of 1 to 64 UCI moves")
    result: list[str] = []
    for item in value:
        if not isinstance(item, str) or len(item) not in (4, 5):
            raise InputError("Expected UCI moves")
        result.append(item)
    return result


def explain_position(board: chess.Board, played: object, solution: object) -> PositionFacts:
    original = line_facts(board, _sequence(played))
    recommended = line_facts(board, _sequence(solution))
    if not original.moves or not recommended.moves:
        raise InputError("Expected legal original and recommended moves")
    return PositionFacts(original, recommended)
