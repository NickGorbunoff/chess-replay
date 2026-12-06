from dataclasses import dataclass

import chess
import chess.engine

from .engine import Evaluation, relative_evaluation, variation_uci

ACCEPTANCE_MARGIN_CP = 75


@dataclass(frozen=True)
class TrainingLine:
    move: str
    evaluation: Evaluation
    variation: tuple[str, ...]


@dataclass(frozen=True)
class TrainingAssessment:
    lines: tuple[TrainingLine, ...] = ()
    accepted_moves: tuple[str, ...] = ()


def improves(move: Evaluation, played: Evaluation, threshold: int) -> bool:
    if move.kind == played.kind == "cp":
        return move.value - played.value >= threshold
    return (move.winning is True and played.winning is not True) or (
        move.kind == "cp" and played.winning is False
    )


def near_best(move: Evaluation, best: Evaluation) -> bool:
    if move.kind == best.kind == "cp":
        return best.value - move.value <= ACCEPTANCE_MARGIN_CP
    return best.winning is True and move.winning is True


def assess_training(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    played: chess.Move,
    previous_best: str,
    depth: int,
    threshold: int,
) -> TrainingAssessment:
    limit = chess.engine.Limit(depth=depth, time=1.0)
    discovery = engine.analyse(
        board, limit, multipv=min(3, board.legal_moves.count()), game=object()
    )
    roots: list[chess.Move] = [played, chess.Move.from_uci(previous_best)]
    for info in discovery:
        pv = info.get("pv")
        if pv:
            roots.append(pv[0])
    roots = list(dict.fromkeys(roots))
    compared = engine.analyse(board, limit, multipv=len(roots), root_moves=roots, game=object())
    lines: list[TrainingLine] = []
    for info in compared:
        pv, score = info.get("pv"), info.get("score")
        if not pv or score is None or pv[0] not in roots:
            return TrainingAssessment()
        lines.append(
            TrainingLine(
                pv[0].uci(), relative_evaluation(score, board.turn), variation_uci(board, pv)
            )
        )
    if {line.move for line in lines} != {move.uci() for move in roots} or len(lines) != len(roots):
        return TrainingAssessment()
    # A time-limited MultiPV search can report a mix of depths and aspiration bounds.
    if len({info.get("depth") for info in compared}) != 1 or any(
        not info.get("depth") or info.get("lowerbound") or info.get("upperbound")
        for info in compared
    ):
        return TrainingAssessment(tuple(lines))

    played_line = next(line for line in lines if line.move == played.uci())
    best = lines[0].evaluation
    accepted = tuple(
        line.move
        for line in lines
        if line.move != played_line.move
        and near_best(line.evaluation, best)
        and improves(line.evaluation, played_line.evaluation, threshold)
    )
    return TrainingAssessment(tuple(lines), accepted)
