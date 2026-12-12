import os
from collections.abc import Iterator
from contextlib import contextmanager
from select import select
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
        # pass_fds may leave the descriptor inheritable in Python.
        os.set_inheritable(fd, False)
        prefix = b""
        if select([fd], [], [], 0)[0]:
            prefix = os.read(fd, 1)
            if not prefix:
                os.close(fd)
                self._requested.set()
                return
        Thread(target=self._read_command, args=(fd, prefix), daemon=True).start()

    def _read_command(self, fd: int, prefix: bytes) -> None:
        with os.fdopen(fd, "rb") as control:
            command = prefix + control.readline(8 - len(prefix))
            while command and command != b"cancel\n":
                command = control.readline(8)
        with self._lock:
            self._requested.set()
            engine = self._engine
        if engine is not None:
            if not command:
                engine.close()
                return
            try:
                engine.quit()
            except TimeoutError:
                engine.close()
            except chess.engine.EngineTerminatedError:
                # The main thread waits for the engine exit.
                return

    @property
    def requested(self) -> bool:
        return self._requested.is_set()

    def check(self) -> None:
        if self.requested:
            raise AnalysisCancelled

    @contextmanager
    def track(self, engine: chess.engine.SimpleEngine) -> Iterator[None]:
        with self._lock:
            self._engine = engine
            already_requested = self._requested.is_set()
        try:
            if already_requested:
                engine.close()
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
