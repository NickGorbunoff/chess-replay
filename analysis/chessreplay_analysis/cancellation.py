import os
from collections.abc import Iterator
from contextlib import contextmanager
from threading import Event, Lock, Thread

import chess.engine


class AnalysisCancelled(Exception):
    """The parent process requested cancellation."""


class Cancellation:
    def __init__(self) -> None:
        self._requested = Event()
        self._lock = Lock()
        self._engine: chess.engine.SimpleEngine | None = None

    def watch(self, fd: int) -> None:
        Thread(target=self._read_command, args=(fd,), daemon=True).start()

    def _read_command(self, fd: int) -> None:
        with os.fdopen(fd, "rb") as control:
            if control.readline(8) != b"cancel\n":
                return
        with self._lock:
            self._requested.set()
            engine = self._engine
        if engine is not None:
            try:
                engine.quit()
            except (TimeoutError, chess.engine.EngineTerminatedError):
                # The main thread waits for the engine exit; Node bounds that wait.
                return

    def check(self) -> None:
        if self._requested.is_set():
            raise AnalysisCancelled

    @contextmanager
    def track(self, engine: chess.engine.SimpleEngine) -> Iterator[None]:
        with self._lock:
            self._engine = engine
            already_requested = self._requested.is_set()
        try:
            if already_requested:
                engine.quit()
                raise AnalysisCancelled
            yield
        finally:
            with self._lock:
                self._engine = None
                requested = self._requested.is_set()
            if requested:
                # A cancelled search can unblock before the subprocess is fully reaped.
                engine.returncode.result(timeout=engine.timeout)
                raise AnalysisCancelled
