from typing import cast
from unittest.mock import Mock

import chess
import chess.engine
import pytest

from chessreplay_analysis.engine import Evaluation
from chessreplay_analysis.training import assess_training, improves, near_best

FEN = "r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4"


@pytest.mark.parametrize(
    ("match_depth", "bound"),
    [(True, ""), (False, ""), (True, "lowerbound"), (True, "upperbound"), (True, "mate")],
)
def test_assessment_rates_comparable_moves_and_leaves_incomplete_searches_for_review(
    match_depth: bool,
    bound: str,
) -> None:
    def line(move: str, cp: int, depth: int) -> chess.engine.InfoDict:
        return {
            "pv": [chess.Move.from_uci(move)],
            "score": chess.engine.PovScore(chess.engine.Cp(cp), chess.WHITE),
            "depth": depth,
        }

    best = line("h5f7", 350, 12)
    close = line("h5g6", 300, 12)
    weak = line("h5h6", 220, 12)
    played = line("h5h3", 100, 12 if match_depth else 11)
    if bound == "lowerbound":
        best["lowerbound"] = True
    elif bound == "upperbound":
        played["upperbound"] = True
    elif bound == "mate":
        best["score"] = chess.engine.PovScore(chess.engine.Mate(1), chess.WHITE)
        best["upperbound"] = True
    engine = Mock(spec=chess.engine.SimpleEngine)
    engine.analyse.side_effect = [[best, close, weak], [best, close, weak, played]]

    response = assess_training(
        cast(chess.engine.SimpleEngine, engine),
        chess.Board(FEN),
        chess.Move.from_uci("h5h3"),
        "h5f7",
        12,
        150,
    )
    assert response.accepted_moves == (("h5f7", "h5g6") if match_depth and not bound else ())
    assert [entry.move for entry in response.lines] == ["h5f7", "h5g6", "h5h6", "h5h3"]
    discovery, comparison = engine.analyse.call_args_list
    assert discovery.kwargs["game"] is not comparison.kwargs["game"]
    assert {move.uci() for move in comparison.kwargs["root_moves"]} == {
        "h5f7",
        "h5g6",
        "h5h6",
        "h5h3",
    }


def test_forced_mates_use_outcomes_instead_of_centipawn_gaps() -> None:
    win = Evaluation("mate", 4, True)
    faster_win = Evaluation("mate", 1, True)
    loss = Evaluation("mate", -4, False)
    positional = Evaluation("cp", 200)
    assert near_best(win, faster_win)
    assert not near_best(positional, faster_win)
    assert improves(positional, loss, 150)
    assert improves(win, positional, 150)
    assert not improves(faster_win, win, 150)
