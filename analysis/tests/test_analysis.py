import json
from io import StringIO
from pathlib import Path
from unittest.mock import MagicMock

import chess
import chess.engine
import pytest

from chessreplay_analysis.analyzer import analyze, mistake_loss
from chessreplay_analysis.cli import main
from chessreplay_analysis.engine import (
    EngineFailure,
    EngineTimeout,
    Evaluation,
    open_stockfish,
    search,
)
from chessreplay_analysis.pgn import InputError, parse_game, player_side, positions
from chessreplay_analysis.settings import AnalysisSettings

FIXTURES = Path(__file__).parent / "fixtures"


def read_fixture(name):
    return (FIXTURES / name).read_text(encoding="utf-8")


def search_reply(score, move):
    return chess.engine.PlayResult(
        move,
        None,
        {
            "score": chess.engine.PovScore(score, chess.WHITE),
            "pv": [move],
        },
    )


@pytest.fixture
def engine(monkeypatch):
    process = MagicMock(spec=chess.engine.SimpleEngine)
    process.id = {"name": "Stockfish test"}
    process.__enter__.return_value = process
    launch = MagicMock(return_value=process)
    monkeypatch.setattr(chess.engine.SimpleEngine, "popen_uci", launch)
    return process, launch


def test_reconstructs_positions_and_converts_castling_and_promotion():
    game = parse_game(read_fixture("opera.pgn"))
    indexed = list(positions(game))
    assert len(indexed) == 33
    assert indexed[0].board.fen() == chess.Board().fen()
    assert indexed[0].played_move.uci() == "e2e4"
    assert indexed[1].board.piece_at(chess.E4) == chess.Piece(chess.PAWN, chess.WHITE)
    assert indexed[22].played_move.uci() == "e1c1"
    assert indexed[22].board.fullmove_number == 12
    assert len(indexed[22].board.move_stack) == 22

    [promotion] = positions(parse_game(read_fixture("promotion.pgn")))
    assert promotion.ply == 1
    assert promotion.board.fullmove_number == 42
    assert promotion.played_move.uci() == "a7a8q"


def test_filters_color_and_matches_player_headers():
    game = parse_game(read_fixture("short-mate.pgn"))
    assert player_side(game, " river BISHOP ") == chess.BLACK
    assert [position.ply for position in positions(game, chess.BLACK)] == [2, 4, 6]
    assert [position.ply for position in positions(game, chess.WHITE)] == [1, 3, 5, 7]
    with pytest.raises(InputError, match="match exactly one"):
        player_side(game, "missing")


@pytest.mark.parametrize(
    "bad_pgn",
    [
        "",
        "1. e4 *",
        "1. e4 nonsense e5 1-0",
        "1. e5 e4 1-0",
        "1. e4 e5 1-0\n1. d4 d5 1-0",
        '[Result "0-1"]\n\n1. e4 e5 1-0',
        '[Variant "Chess960"]\n\n1. e4 e5 1-0',
        "1. e4 (1. d4 e5 1-0",
        "1. e4 {unfinished 1-0",
        "1. f3 e5 2. g4 Qh4# 1-0",
    ],
)
def test_rejects_bad_pgn(bad_pgn):
    with pytest.raises(InputError):
        parse_game(bad_pgn)


@pytest.mark.parametrize(("turn", "expected"), [(chess.WHITE, 175), (chess.BLACK, -175)])
def test_scores_from_movers_perspective(engine, turn, expected):
    process, _ = engine
    board = chess.Board()
    if turn == chess.BLACK:
        board.push_uci("e2e4")
    move = next(iter(board.legal_moves))
    process.play.return_value = search_reply(chess.engine.Cp(175), move)
    result = search(process, board, chess.engine.Limit(depth=3), move)
    assert result.evaluation == Evaluation("cp", expected)
    assert result.pv == (move.uci(),)
    assert process.play.call_args.kwargs["root_moves"] == [move]


def test_centipawn_threshold_is_inclusive_and_loss_is_never_negative():
    assert mistake_loss(Evaluation("cp", 100), Evaluation("cp", -50), 150) == (True, 150)
    assert mistake_loss(Evaluation("cp", 100), Evaluation("cp", -49), 150) == (False, 149)
    assert mistake_loss(Evaluation("cp", -50), Evaluation("cp", 100), 150) == (False, 0)


def test_mate_policy_and_zero_mate_direction(engine):
    assert mistake_loss(Evaluation("mate", 2, True), Evaluation("cp", 400), 150) == (True, None)
    assert mistake_loss(Evaluation("cp", -500), Evaluation("mate", -1, False), 150) == (True, None)
    assert mistake_loss(Evaluation("mate", 2, True), Evaluation("mate", 5, True), 150) == (
        False,
        None,
    )
    process, _ = engine
    board = chess.Board()
    move = chess.Move.from_uci("e2e4")
    for score, winning in [(chess.engine.MateGiven, True), (chess.engine.Mate(0), False)]:
        process.play.return_value = search_reply(score, move)
        outcome = search(process, board, chess.engine.Limit(depth=3))
        assert outcome.evaluation == Evaluation("mate", 0, winning)


def test_cli_returns_versioned_json_and_reuses_engine(engine, capsys, tmp_path):
    process, launch = engine
    process.play.side_effect = [
        search_reply(chess.engine.Cp(151), chess.Move.from_uci("d2d4")),
        search_reply(chess.engine.Cp(1), chess.Move.from_uci("e2e4")),
    ]
    request = tmp_path / "request.json"
    request.write_text(
        json.dumps(
            {
                "version": 1,
                "pgn": read_fixture("short-mate.pgn"),
                "side": "white",
                "settings": {"max_positions": 1, "threshold_cp": 150},
            }
        ),
        encoding="utf-8",
    )
    assert main(["--json-input", str(request)]) == 0
    captured = capsys.readouterr()
    assert captured.err == ""
    result = json.loads(captured.out)
    assert result["version"] == 1
    assert result["analyzed_positions"] == 1
    assert result["mistakes"] == [
        {
            "ply": 1,
            "move_number": 1,
            "color": "white",
            "fen": chess.Board().fen(),
            "played_move": "e2e4",
            "best_move": "d2d4",
            "centipawn_loss": 150,
            "best_evaluation": {"kind": "cp", "value": 151, "winning": None},
            "played_evaluation": {"kind": "cp", "value": 1, "winning": None},
            "principal_variation": ["d2d4"],
            "settings": result["settings"],
        }
    ]
    launch.assert_called_once()
    process.configure.assert_called_once_with({"Threads": 1, "Hash": 16})
    assert process.play.call_count == 2
    assert process.play.call_args_list[0].args[1] == process.play.call_args_list[1].args[1]
    process.quit.assert_called_once()
    process.__exit__.assert_called_once()


@pytest.mark.parametrize(
    ("failure", "code"),
    [
        (TimeoutError(), 4),
        (chess.engine.EngineTerminatedError("crash"), 3),
    ],
)
def test_cli_maps_engine_failure_and_closes_process(engine, capsys, failure, code):
    process, _ = engine
    process.play.side_effect = failure
    assert main([str(FIXTURES / "short-mate.pgn"), "--max-positions", "1"]) == code
    captured = capsys.readouterr()
    assert captured.out == ""
    assert captured.err.startswith("Engine ")
    process.__exit__.assert_called_once()


def test_missing_engine_and_invalid_search_reply(engine):
    process, launch = engine
    with pytest.raises(EngineFailure, match="missing an evaluation"):
        process.play.return_value = chess.engine.PlayResult(None, None)
        analyze(parse_game(read_fixture("short-mate.pgn")), "fake", AnalysisSettings())
    process.__exit__.assert_called_once()

    launch.side_effect = FileNotFoundError()
    with pytest.raises(EngineFailure, match="executable not found"):
        with open_stockfish("missing", AnalysisSettings()):
            pytest.fail("A missing executable cannot be used")


def test_cli_reads_stdin_and_rejects_unsupported_json_version(capsys, monkeypatch):
    monkeypatch.setattr("sys.stdin", StringIO('{"version":3,"pgn":"invalid"}'))
    assert main(["--json-input"]) == 2
    captured = capsys.readouterr()
    assert captured.out == ""
    assert "version 1 or 2" in captured.err


def test_stalled_uci_process_is_terminated_and_reaped(monkeypatch, tmp_path):
    executable = tmp_path / "stalling-engine"
    executable.write_text(
        """#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    uci)
      printf '%s\n' 'id name Stalling engine' \\
        'option name Threads type spin default 1 min 1 max 16' \\
        'option name Hash type spin default 16 min 1 max 1024' 'uciok'
      ;;
    isready) printf '%s\n' 'readyok' ;;
  esac
done
""",
        encoding="utf-8",
    )
    executable.chmod(0o700)
    launched = []
    popen = chess.engine.SimpleEngine.popen_uci

    def track_process(command, *, timeout):
        # This test times out a search, so allow the fixture a separate startup budget.
        process = popen(command, timeout=5.0)
        process.timeout = timeout
        launched.append(process)
        return process

    monkeypatch.setattr(chess.engine.SimpleEngine, "popen_uci", track_process)
    with pytest.raises(EngineTimeout):
        analyze(
            parse_game(read_fixture("short-mate.pgn")),
            str(executable),
            AnalysisSettings(time_seconds=0.01, timeout_seconds=0.4, max_positions=1),
        )
    [terminated] = launched
    assert terminated.returncode.result(timeout=3) is not None
