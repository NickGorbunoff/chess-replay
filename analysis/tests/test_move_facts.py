import json
from pathlib import Path

import chess
import pytest

from chessreplay_analysis.move_facts import PositionFacts, explain_position
from chessreplay_analysis.pgn import InputError
from chessreplay_analysis.puzzles import puzzle_request

FIXTURES = json.loads((Path(__file__).parent / "fixtures/explanation-positions.json").read_text())


@pytest.mark.parametrize("fixture", FIXTURES, ids=[fixture["name"] for fixture in FIXTURES])
def test_explanation_facts(fixture: dict[str, str | list[str] | bool | int]) -> None:
    fen = fixture["fen"]
    assert isinstance(fen, str)
    board = chess.Board(fen)
    result = puzzle_request(
        json.dumps(
            {
                "version": 1,
                "operation": "explain_facts",
                "fen": board.fen(en_passant="fen"),
                "color": "white" if board.turn else "black",
                "played_line": fixture["played"],
                "solution_line": fixture["solution"],
            }
        ),
        "/no/stockfish/needed",
    )
    assert isinstance(result, PositionFacts)
    assert [move.san for move in result.played.moves] == fixture["played_san"]
    assert [move.san for move in result.solution.moves] == fixture["solution_san"]
    expected = fixture["solution"]
    assert isinstance(expected, list)
    assert [move.uci for move in result.solution.moves] == expected[: len(result.solution.moves)]
    solution = result.solution.moves[0]
    assert solution.material_change == fixture.get("material", 0 if not solution.capture else 1)
    assert solution.promotion == fixture.get("promotion")
    assert solution.mate == fixture.get("mate", False)
    assert solution.castling == fixture.get("castling", False)
    assert solution.en_passant == fixture.get("en_passant", False)
    assert result.solution.truncated == fixture.get("truncated", False)
    if "reply_capture" in fixture:
        assert result.played.moves[1].capture == fixture["reply_capture"]
        assert result.played.moves[1].material_change == 5
    if "attackers" in fixture:
        assert list(solution.attackers) == fixture["attackers"]
        assert list(solution.defenders) == fixture["defenders"]


def test_rejects_an_illegal_first_move() -> None:
    with pytest.raises(InputError, match="legal original and recommended"):
        explain_position(chess.Board(), ["a2a3"], ["e2e5"])
