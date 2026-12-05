import json
from unittest.mock import patch

import chess
import chess.engine
import pytest

from chessreplay_analysis.engine import Evaluation
from chessreplay_analysis.pgn import InputError
from chessreplay_analysis.puzzles import (
    MoveCheck,
    RejectedPuzzle,
    ValidatedPuzzle,
    clearly_better,
    puzzle_request,
    validate_puzzle,
)
from chessreplay_analysis.settings import AnalysisSettings

WHITE_FEN = "r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4"
BLACK_FEN = "rnb1k1nr/pppp1ppp/8/2b1p3/4P2q/2N2N2/PPPP1PPP/R1BQKB1R b KQkq - 4 4"
SETTINGS = AnalysisSettings(depth=12, time_seconds=0.25)


@pytest.mark.parametrize(
    ("fen", "color", "played", "solution", "reason"),
    [
        ("invalid", "white", "h5h3", "h5f7", "invalid_position"),
        (WHITE_FEN, "black", "h5h3", "h5f7", "invalid_position"),
        (WHITE_FEN, "white", "e2e4", "h5f7", "illegal_played_move"),
        (WHITE_FEN, "white", "h5h3", "h5h1", "illegal_recommended_move"),
        (WHITE_FEN, "white", "h5f7", "h5f7", "identical_moves"),
    ],
)
def test_invalid_candidates_do_not_start_stockfish(
    fen: str, color: str, played: str, solution: str, reason: str
) -> None:
    with patch("chessreplay_analysis.puzzles.open_stockfish") as engine:
        result = validate_puzzle(fen, color, played, solution, "unused", SETTINGS, 150, 75)
        assert isinstance(result, RejectedPuzzle)
        assert result.reason == reason
        engine.assert_not_called()


@pytest.mark.parametrize(
    ("fen", "color", "played", "solution", "rival"),
    [
        (WHITE_FEN, "white", "h5h3", "h5f7", "h5g6"),
        (BLACK_FEN, "black", "h4h6", "h4f2", "h4g3"),
    ],
)
@pytest.mark.parametrize(
    ("best_cp", "played_cp", "rival_cp", "expected"),
    [
        (350, 50, 200, "accepted"),
        (190, 50, 80, "insufficient_improvement"),
        (350, 50, 300, "ambiguous_solution"),
        (350, 50, 200, "recommendation_changed"),
    ],
)
def test_rechecks_engine_recommendation_and_strongest_rival(
    fen: str,
    color: str,
    played: str,
    solution: str,
    rival: str,
    best_cp: int,
    played_cp: int,
    rival_cp: int,
    expected: str,
) -> None:
    board = chess.Board(fen)

    def reply(uci: str, cp: int) -> chess.engine.PlayResult:
        move = chess.Move.from_uci(uci)
        return chess.engine.PlayResult(
            move,
            None,
            {"score": chess.engine.PovScore(chess.engine.Cp(cp), board.turn), "pv": [move]},
        )

    with patch("chessreplay_analysis.puzzles.open_stockfish") as engine:
        process = engine.return_value.__enter__.return_value
        process.id = {"name": "Stockfish fixture"}
        first = rival if expected == "recommendation_changed" else solution
        process.play.side_effect = [
            reply(first, best_cp),
            reply(played, played_cp),
            reply(rival, rival_cp),
        ]
        result = validate_puzzle(fen, color, played, solution, "unused", SETTINGS, 150, 75)
        if expected == "accepted":
            assert result == ValidatedPuzzle(solution, (solution,), "Stockfish fixture")
        else:
            assert isinstance(result, RejectedPuzzle)
            assert result.reason == expected

        calls = process.play.call_args_list
        assert calls[0].kwargs["root_moves"] is None
        if len(calls) >= 2:
            assert calls[1].kwargs["root_moves"] == [chess.Move.from_uci(played)]
        if len(calls) == 3:
            assert set(calls[2].kwargs["root_moves"]) == (
                set(board.legal_moves) - {chess.Move.from_uci(solution)}
            )
        assert all(call.args[1] == chess.engine.Limit(depth=12, time=0.25) for call in calls)


@pytest.mark.parametrize(
    ("best", "other", "expected"),
    [
        (Evaluation("cp", -30), Evaluation("cp", -105), True),
        (Evaluation("mate", 1, True), Evaluation("cp", 500), True),
        (Evaluation("cp", -500), Evaluation("mate", -3, False), True),
        (Evaluation("mate", 1, True), Evaluation("mate", 3, True), False),
        (Evaluation("mate", -8, False), Evaluation("mate", -1, False), False),
        (Evaluation("cp", 900), Evaluation("mate", 1, True), False),
    ],
)
def test_centipawn_and_mate_policy(best: Evaluation, other: Evaluation, expected: bool) -> None:
    assert clearly_better(best, other, 75) is expected


def test_move_check_uses_chess_rules_without_starting_stockfish() -> None:
    request = {"version": 1, "operation": "check_move", "fen": WHITE_FEN, "color": "white"}
    with patch("chessreplay_analysis.puzzles.open_stockfish") as engine:
        assert puzzle_request(json.dumps(request | {"move": "h5f7"}), "") == MoveCheck(True)
        assert puzzle_request(json.dumps(request | {"move": "h5h3"}), "") == MoveCheck(True)
        assert puzzle_request(json.dumps(request | {"move": "h5h1"}), "") == MoveCheck(False)
        with pytest.raises(InputError):
            puzzle_request(json.dumps(request | {"move": "h5f7", "version": True}), "")
        engine.assert_not_called()
