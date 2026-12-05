from dataclasses import dataclass
from itertools import islice
from typing import Literal

import chess
import chess.engine
import chess.pgn

from .cancellation import Cancellation
from .engine import EngineFailure, Evaluation, open_stockfish, search
from .pgn import positions
from .settings import AnalysisSettings


@dataclass(frozen=True)
class Mistake:
    ply: int
    move_number: int
    color: Literal["white", "black"]
    fen: str
    played_move: str
    best_move: str
    best_evaluation: Evaluation
    played_evaluation: Evaluation
    centipawn_loss: int | None
    principal_variation: tuple[str, ...]
    settings: AnalysisSettings


@dataclass(frozen=True)
class Analysis:
    version: int
    engine_version: str
    analyzed_positions: int
    settings: AnalysisSettings
    mistakes: list[Mistake]


def mistake_loss(best: Evaluation, played: Evaluation, threshold: int) -> tuple[bool, int | None]:
    if best.kind == played.kind == "cp":
        loss = max(0, best.value - played.value)
        return loss >= threshold, loss
    # A shorter mate in an already won or lost position is outside this heuristic.
    lost_winning_mate = best.winning is True and played.winning is not True
    allowed_losing_mate = best.winning is not False and played.winning is False
    return lost_winning_mate or allowed_losing_mate, None


def analyze(
    game: chess.pgn.Game,
    executable: str,
    settings: AnalysisSettings,
    side: chess.Color | None = None,
    cancellation: Cancellation | None = None,
) -> Analysis:
    limit = chess.engine.Limit(depth=settings.depth, time=settings.time_seconds)
    mistakes: list[Mistake] = []
    count = 0

    with open_stockfish(executable, settings, cancellation) as engine:
        engine_version = engine.id.get("name")
        if not engine_version or not engine_version.strip():
            raise EngineFailure("Stockfish did not identify itself")
        for position in islice(positions(game, side), settings.max_positions):
            board, played = position.board, position.played_move
            count += 1
            best = search(engine, board, limit)
            if best.pv[0] == played.uci():
                continue
            actual = search(engine, board, limit, played)
            candidate, loss = mistake_loss(
                best.evaluation, actual.evaluation, settings.threshold_cp
            )
            if candidate:
                mistakes.append(
                    Mistake(
                        ply=position.ply,
                        move_number=board.fullmove_number,
                        color="white" if board.turn else "black",
                        fen=board.fen(),
                        played_move=played.uci(),
                        best_move=best.pv[0],
                        best_evaluation=best.evaluation,
                        played_evaluation=actual.evaluation,
                        centipawn_loss=loss,
                        principal_variation=best.pv,
                        settings=settings,
                    )
                )
    return Analysis(1, engine_version, count, settings, mistakes)
