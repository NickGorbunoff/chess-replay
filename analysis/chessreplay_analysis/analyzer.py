from dataclasses import dataclass, replace
from itertools import islice
from time import monotonic
from typing import Literal

import chess
import chess.engine
import chess.pgn

from .cancellation import Cancellation
from .engine import EngineFailure, Evaluation, open_stockfish, search
from .pgn import positions
from .settings import AnalysisSettings
from .training import TrainingAssessment, assess_training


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
    training: TrainingAssessment | None = None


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
    *,
    include_training: bool = False,
) -> Analysis:
    limit = chess.engine.Limit(depth=settings.depth, time=settings.time_seconds)
    mistakes: list[Mistake] = []
    count = 0
    training_positions: dict[int, tuple[chess.Board, chess.Move]] = {}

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
                if include_training:
                    training_positions[position.ply] = (board, played)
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
        if include_training:
            # Assess candidates after the original pass, with a clean search for each comparison.
            training_deadline = monotonic() + 25
            for index, mistake in enumerate(mistakes):
                if cancellation is not None:
                    cancellation.check()
                board, played = training_positions[mistake.ply]
                training = (
                    assess_training(
                        engine,
                        board,
                        played,
                        mistake.best_move,
                        settings.depth,
                        settings.threshold_cp,
                    )
                    if monotonic() < training_deadline
                    else TrainingAssessment()
                )
                mistakes[index] = replace(mistake, training=training)
    return Analysis(2 if include_training else 1, engine_version, count, settings, mistakes)
