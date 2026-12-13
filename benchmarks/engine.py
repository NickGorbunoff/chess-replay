#!/opt/analyzer/bin/python
import json
import os
import signal
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import chess.pgn

SETTINGS = {
    "depth": 10,
    "time_seconds": 0.08,
    "timeout_seconds": 5.0,
    "threshold_cp": 150,
    "max_positions": 100,
    "threads": 1,
    "hash_mb": 16,
}
FIXTURES = {
    "short": Path("/benchmark-fixtures/short-mate.pgn"),
    "medium": Path("/benchmark-fixtures/opera.pgn"),
    "long": Path(__file__).with_name("long.pgn"),
}


def engine_proxy() -> int:
    # Preserve the stdio UCI transport and measure the actual Stockfish child via Linux wait4.
    stats = Path(os.environ["BENCH_ENGINE_STATS"])
    watch_search = os.environ["BENCH_ENGINE_CANCEL"] == "1"
    engine = subprocess.Popen(
        [os.environ["STOCKFISH_PATH"]],
        stdin=subprocess.PIPE if watch_search else None,
        bufsize=0,
    )
    if engine.stdin is not None:
        # Match the first search after UCI startup. Stdout goes straight to the analyzer.
        searching = stats.with_suffix(".search")
        with engine.stdin:
            for command in sys.stdin.buffer:
                try:
                    engine.stdin.write(command)
                except BrokenPipeError:
                    break
                if command.startswith(b"go ") and not searching.exists():
                    searching.touch()
                if command.strip() == b"quit":
                    break
    _, status, usage = os.wait4(engine.pid, 0)
    engine.returncode = os.waitstatus_to_exitcode(status)
    stats.write_text(
        json.dumps(
            {
                "engineCpuMs": 1000 * (usage.ru_utime + usage.ru_stime),
                "enginePeakRssKiB": usage.ru_maxrss,
            }
        )
    )
    return engine.returncode


def measure(pgn: str, cancel: bool) -> dict:
    with tempfile.TemporaryDirectory() as directory:
        stats = Path(directory) / "stockfish.json"
        payload = Path(directory) / "input.json"
        payload.write_text(json.dumps({"version": 2, "pgn": pgn, "settings": SETTINGS}))
        read_fd, write_fd = os.pipe()
        try:
            with tempfile.TemporaryFile() as output:
                started = time.monotonic()
                cli = subprocess.Popen(
                    [
                        sys.executable,
                        "-m",
                        "chessreplay_analysis.cli",
                        str(payload),
                        "--json-input",
                        "--stockfish",
                        __file__,
                        "--control-fd",
                        str(read_fd),
                    ],
                    stdout=output,
                    pass_fds=(read_fd,),
                    start_new_session=True,
                    env={
                        **os.environ,
                        "BENCH_ENGINE_STATS": str(stats),
                        "BENCH_ENGINE_CANCEL": str(int(cancel)),
                    },
                )
                try:
                    cancel_started = None
                    if cancel:
                        deadline = time.monotonic() + 5
                        searching = stats.with_suffix(".search")
                        while time.monotonic() < deadline and cli.poll() is None:
                            if searching.exists():
                                break
                            time.sleep(0.002)
                        else:
                            raise RuntimeError(
                                "Stockfish did not start a search before cancellation"
                            )
                        cancel_started = time.monotonic()
                        os.write(write_fd, b"cancel\n")
                    code = cli.wait(timeout=45 if not cancel else 8)
                    finished = time.monotonic()
                finally:
                    if cli.poll() is None or not stats.exists():
                        try:
                            os.killpg(cli.pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
                        cli.wait()
                expected = 5 if cancel else 0
                if code != expected:
                    raise RuntimeError(f"Analyzer exited {code}, expected {expected}")
                result = json.loads(stats.read_text())
                result["wallMs"] = 1000 * (finished - started)
                if cancel_started is not None:
                    result["cancelMs"] = 1000 * (finished - cancel_started)
                else:
                    output.seek(0)
                    data = json.load(output)
                    result["positions"] = data["analyzed_positions"]
                    result["mistakes"] = len(data["mistakes"])
                return result
        finally:
            os.close(read_fd)
            os.close(write_fd)


if __name__ == "__main__":
    if len(sys.argv) == 1:
        sys.exit(engine_proxy())
    if sys.argv[1:] != ["run"]:
        sys.exit("Usage: engine.py run")
    print(json.dumps({"settings": SETTINGS}), flush=True)
    for name, fixture in FIXTURES.items():
        pgn = fixture.read_text()
        with fixture.open() as stream:
            plies = sum(1 for _ in chess.pgn.read_game(stream).mainline_moves())
        for cancel in (False, True):
            measure(pgn, cancel)
            for _ in range(3):
                print(
                    json.dumps(
                        {
                            "game": name,
                            "plies": plies,
                            "cancel": cancel,
                            **measure(pgn, cancel),
                        }
                    ),
                    flush=True,
                )
