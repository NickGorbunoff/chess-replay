import json
from dataclasses import dataclass
from typing import Literal

import chess
import chess.engine

from .cancellation import Cancellation
from .engine import EngineFailure, Evaluation, open_stockfish, search
from .move_facts import PositionFacts, explain_position
from .pgn import InputError
from .settings import AnalysisSettings, read_settings

type Rejection = Literal[
    "invalid_position",
    "illegal_played_move",
    "illegal_recommended_move",
    "identical_moves",
    "recommendation_changed",
    "insufficient_improvement",
    "ambiguous_solution",
]


@dataclass(frozen=True)
class RejectedPuzzle:
    reason: Rejection
    version: int = 1
    status: Literal["rejected"] = "rejected"


@dataclass(frozen=True)
class ValidatedPuzzle:
    solution: str
    principal_variation: tuple[str, ...]
    engine_version: str
    version: int = 1
    status: Literal["accepted"] = "accepted"


@dataclass(frozen=True)
class MoveCheck:
    legal: bool
    version: int = 1


def board_from_fen(fen: str, color: str) -> chess.Board | None:
    if len(fen.split()) != 6:
        return None
    try:
        board = chess.Board(fen)
    except ValueError:
        return None
    if not board.is_valid() or board.turn != (color == "white") or board.is_game_over():
        return None
    return board


def legal_move(board: chess.Board, uci: str) -> chess.Move | None:
    try:
        move = chess.Move.from_uci(uci)
    except ValueError:
        return None
    return move if board.is_legal(move) else None


def clearly_better(best: Evaluation, other: Evaluation, minimum_cp: int) -> bool:
    if best.kind == other.kind == "cp":
        return best.value - other.value >= minimum_cp
    # Prefer preserving a forced win or avoiding a forced loss. Mate length alone is ambiguous.
    if best.kind == "mate":
        return best.winning is True and other.winning is not True
    return other.kind == "mate" and other.winning is False


def validate_puzzle(
    fen: str,
    color: str,
    played_uci: str,
    recommended_uci: str,
    executable: str,
    settings: AnalysisSettings,
    min_improvement_cp: int,
    min_margin_cp: int,
    cancellation: Cancellation | None = None,
) -> ValidatedPuzzle | RejectedPuzzle:
    board = board_from_fen(fen, color)
    if board is None:
        return RejectedPuzzle("invalid_position")
    played = legal_move(board, played_uci)
    if played is None:
        return RejectedPuzzle("illegal_played_move")
    recommended = legal_move(board, recommended_uci)
    if recommended is None:
        return RejectedPuzzle("illegal_recommended_move")
    if played == recommended:
        return RejectedPuzzle("identical_moves")

    limit = chess.engine.Limit(depth=settings.depth, time=settings.time_seconds)
    with open_stockfish(executable, settings, cancellation) as engine:
        best = search(engine, board, limit)
        if best.pv[0] != recommended_uci:
            return RejectedPuzzle("recommendation_changed")
        actual = search(engine, board, limit, played)
        if not clearly_better(best.evaluation, actual.evaluation, min_improvement_cp):
            return RejectedPuzzle("insufficient_improvement")

        alternatives = [move for move in board.legal_moves if move != recommended]
        rival = search(engine, board, limit, alternatives=alternatives)
        if not clearly_better(best.evaluation, rival.evaluation, min_margin_cp):
            return RejectedPuzzle("ambiguous_solution")

        engine_name = engine.id.get("name")
        if not engine_name or not engine_name.strip():
            raise EngineFailure("Stockfish did not identify itself")
        return ValidatedPuzzle(recommended_uci, best.pv, engine_name)


def puzzle_request(
    text: str, executable: str, cancellation: Cancellation | None = None
) -> ValidatedPuzzle | RejectedPuzzle | MoveCheck | PositionFacts:
    try:
        value: object = json.loads(text)
    except ValueError as error:
        raise InputError("Invalid puzzle JSON request") from error
    if not isinstance(value, dict):
        raise InputError("Expected a version 1 puzzle request")
    version = value.get("version")
    if type(version) is not int or version != 1:
        raise InputError("Expected a version 1 puzzle request")
    operation, fen, color = value.get("operation"), value.get("fen"), value.get("color")
    if not isinstance(fen, str) or color not in ("white", "black"):
        raise InputError("A FEN and player color are required")
    if operation == "check_move":
        move = value.get("move")
        if not isinstance(move, str):
            raise InputError("A UCI move is required")
        board = board_from_fen(fen, color)
        if board is None:
            raise InputError("Invalid puzzle position")
        return MoveCheck(legal_move(board, move) is not None)
    if operation == "explain_facts":
        board = board_from_fen(fen, color)
        if board is None:
            raise InputError("Invalid puzzle position")
        return explain_position(board, value.get("played_line"), value.get("solution_line"))
    if operation != "validate_puzzle":
        raise InputError("Unknown puzzle operation")

    played, recommended = value.get("played_move"), value.get("recommended_move")
    settings = value.get("settings")
    improvement, margin = value.get("min_improvement_cp"), value.get("min_margin_cp")
    if not isinstance(played, str) or not isinstance(recommended, str):
        raise InputError("Played and recommended UCI moves are required")
    if not isinstance(settings, dict):
        raise InputError("Puzzle search settings are required")
    if (
        type(improvement) is not int
        or type(margin) is not int
        or not 1 <= improvement <= 10_000
        or not 1 <= margin <= 10_000
    ):
        raise InputError("Puzzle thresholds must be integers from 1 to 10000")
    return validate_puzzle(
        fen,
        color,
        played,
        recommended,
        executable,
        read_settings(settings),
        improvement,
        margin,
        cancellation,
    )
