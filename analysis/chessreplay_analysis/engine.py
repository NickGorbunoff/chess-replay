from collections.abc import Iterator, Sequence
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from typing import Literal

import chess
import chess.engine

from .cancellation import Cancellation
from .settings import AnalysisSettings


class EngineFailure(RuntimeError):
    """The local engine could not provide a usable search result."""


class EngineTimeout(EngineFailure):
    """An engine operation exceeded its time budget."""


@dataclass(frozen=True)
class Evaluation:
    kind: Literal["cp", "mate"]
    value: int
    # Zero means already mated or already delivered mate, depending on this field.
    winning: bool | None = None


@dataclass(frozen=True)
class Search:
    evaluation: Evaluation
    pv: tuple[str, ...]


@contextmanager
def open_stockfish(
    executable: str, settings: AnalysisSettings, cancellation: Cancellation | None = None
) -> Iterator[chess.engine.SimpleEngine]:
    if cancellation is not None:
        cancellation.check()
    try:
        with chess.engine.SimpleEngine.popen_uci(
            executable, timeout=settings.timeout_seconds
        ) as engine:
            with cancellation.track(engine) if cancellation is not None else nullcontext():
                engine.configure({"Threads": settings.threads, "Hash": settings.hash_mb})
                yield engine
                if cancellation is not None:
                    cancellation.check()
                engine.quit()
    except FileNotFoundError as error:
        raise EngineFailure(f"Stockfish executable not found: {executable}") from error
    except TimeoutError as error:
        raise EngineTimeout("Stockfish exceeded its operation timeout") from error
    except (OSError, chess.engine.EngineError) as error:
        raise EngineFailure(f"Stockfish failed: {error}") from error


def search(
    engine: chess.engine.SimpleEngine,
    board: chess.Board,
    limit: chess.engine.Limit,
    played_move: chess.Move | None = None,
    *,
    alternatives: Sequence[chess.Move] | None = None,
) -> Search:
    # play() exposes the final bestmove and search info without cancelling an analysis stream.
    roots = [played_move] if played_move is not None else alternatives
    result = engine.play(
        board,
        limit,
        root_moves=roots,
        info=chess.engine.INFO_SCORE | chess.engine.INFO_PV,
    )
    score, pv = result.info.get("score"), result.info.get("pv")
    if not isinstance(score, chess.engine.PovScore) or not pv:
        raise EngineFailure("Stockfish response is missing an evaluation or principal variation")
    if roots is not None and pv[0] not in roots:
        raise EngineFailure("Stockfish returned a PV outside the requested root move")
    if result.move != pv[0]:
        raise EngineFailure("Stockfish returned an inconsistent best move and PV")

    return Search(relative_evaluation(score, board.turn), variation_uci(board, pv))


def variation_uci(board: chess.Board, moves: Sequence[chess.Move]) -> tuple[str, ...]:
    position = board.copy(stack=False)
    for move in moves:
        if not position.is_legal(move):
            raise EngineFailure("Stockfish returned an illegal principal variation")
        position.push(move)
    return tuple(move.uci() for move in moves)


def relative_evaluation(score: chess.engine.PovScore, color: chess.Color) -> Evaluation:
    relative = score.pov(color)
    mate = relative.mate()
    if mate is not None:
        return Evaluation("mate", mate, relative > chess.engine.Cp(0))
    cp = relative.score()
    if cp is None:
        raise EngineFailure("Stockfish returned an unsupported evaluation")
    return Evaluation("cp", cp)
