import os
import shutil
from pathlib import Path

import chess
import chess.engine
import pytest

from chessreplay_analysis.analyzer import analyze
from chessreplay_analysis.engine import open_stockfish, search
from chessreplay_analysis.pgn import parse_game
from chessreplay_analysis.puzzles import RejectedPuzzle, ValidatedPuzzle, validate_puzzle
from chessreplay_analysis.settings import AnalysisSettings

pytestmark = pytest.mark.integration
FIXTURES = Path(__file__).parent / "fixtures"


@pytest.fixture(scope="module")
def stockfish():
    configured = os.getenv("STOCKFISH_PATH")
    executable = shutil.which(configured if configured is not None else "stockfish")
    if executable is None:
        if configured is not None:
            pytest.fail("STOCKFISH_PATH does not identify an executable")
        pytest.skip("Stockfish executable unavailable")
    return executable


def test_real_stockfish_pgn_and_process_cleanup(monkeypatch, stockfish):
    launched = []
    popen = chess.engine.SimpleEngine.popen_uci

    def track_process(*args, **kwargs):
        engine = popen(*args, **kwargs)
        launched.append(engine)
        return engine

    monkeypatch.setattr(chess.engine.SimpleEngine, "popen_uci", track_process)
    game = parse_game((FIXTURES / "opera.pgn").read_text(encoding="utf-8"))
    result = analyze(game, stockfish, AnalysisSettings(depth=6, max_positions=8), chess.BLACK)
    assert result.analyzed_positions == 8
    for mistake in result.mistakes:
        assert mistake.color == "black"
        assert mistake.ply % 2 == 0
        board = chess.Board(mistake.fen)
        assert chess.Move.from_uci(mistake.played_move) in board.legal_moves
        assert chess.Move.from_uci(mistake.best_move) in board.legal_moves
        assert mistake.principal_variation[0] == mistake.best_move

    [process] = launched
    assert process.returncode.result(timeout=3) == 0


def test_real_stockfish_detects_allowing_a_forced_mate(stockfish):
    game = parse_game((FIXTURES / "short-mate.pgn").read_text(encoding="utf-8"))
    result = analyze(game, stockfish, AnalysisSettings(depth=8, max_positions=3), chess.BLACK)
    candidate = next(mistake for mistake in result.mistakes if mistake.ply == 6)
    assert candidate.played_move == "g8f6"
    assert candidate.best_move != candidate.played_move
    assert candidate.played_evaluation.kind == "mate"
    assert candidate.played_evaluation.winning is False
    assert candidate.centipawn_loss is None


@pytest.mark.parametrize(
    ("color", "played", "solution"),
    [("white", "h5h3", "h5f7"), ("black", "h4h6", "h4f2")],
)
def test_real_stockfish_validates_a_unique_mate_for_each_color(
    stockfish: str, color: str, played: str, solution: str
) -> None:
    game = parse_game((FIXTURES / "short-mate.pgn").read_text(encoding="utf-8"))
    position = game.end().parent
    assert position is not None
    board = position.board()
    if color == "black":
        board = board.mirror()
    result = validate_puzzle(
        board.fen(),
        color,
        played,
        solution,
        stockfish,
        AnalysisSettings(depth=12, time_seconds=0.25),
        150,
        75,
    )
    assert isinstance(result, ValidatedPuzzle)
    assert result.solution == solution
    assert result.principal_variation[0] == solution
    assert "stockfish" in result.engine_version.lower()


def test_real_stockfish_rejects_multiple_mating_moves(stockfish: str) -> None:
    board = chess.Board("7k/5K2/6Q1/8/8/8/8/8 w - - 0 1")
    assert sum(board.san(move).endswith("#") for move in board.legal_moves) > 1
    settings = AnalysisSettings(depth=12, time_seconds=0.25)
    with open_stockfish(stockfish, settings) as engine:
        best = search(engine, board, chess.engine.Limit(depth=12, time=0.25))
    result = validate_puzzle(board.fen(), "white", "f7f8", best.pv[0], stockfish, settings, 150, 75)
    assert result == RejectedPuzzle("ambiguous_solution")
