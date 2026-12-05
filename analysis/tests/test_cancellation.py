import os
import signal
import subprocess
import sys
from pathlib import Path
from time import monotonic, sleep

import pytest

FIXTURES = Path(__file__).parent / "fixtures"


@pytest.mark.parametrize("puzzle", [False, True])
def test_cli_cancels_active_uci_search_and_waits_for_engine_exit(
    tmp_path: Path, puzzle: bool
) -> None:
    executable = tmp_path / "engine"
    executable.write_text(
        f"#!{sys.executable}\n"
        """import sys
from pathlib import Path
from time import monotonic, sleep
import os

for line in sys.stdin:
    command = line.strip()
    if command == "uci":
        print("id name Cancellation fixture", flush=True)
        print("option name Threads type spin default 1 min 1 max 16", flush=True)
        print("option name Hash type spin default 16 min 1 max 1024", flush=True)
        print("uciok", flush=True)
    elif command == "isready":
        print("readyok", flush=True)
    elif command.startswith("go "):
        Path("engine-pid.tmp").write_text(str(os.getpid()), encoding="utf-8")
        Path("engine-pid.tmp").rename("engine-pid")
    elif command == "quit":
        Path("engine-quit").touch()
        sys.exit(0)
""",
        encoding="utf-8",
    )
    executable.chmod(0o700)
    ready = tmp_path / "engine-pid"
    if puzzle:
        data = """{"version":1,"operation":"validate_puzzle",
            "fen":"r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4",
            "color":"white","played_move":"h5h3","recommended_move":"h5f7",
            "settings":{"time_seconds":1},"min_improvement_cp":150,"min_margin_cp":75}"""
        mode = ["--puzzle-json"]
    else:
        data = (FIXTURES / "short-mate.pgn").read_text(encoding="utf-8")
        mode = ["--time-seconds", "1"]

    read_fd, write_fd = os.pipe()
    try:
        with subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-m",
                "chessreplay_analysis.cli",
                *mode,
                "--stockfish",
                str(executable),
                "--control-fd",
                str(read_fd),
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            cwd=tmp_path,
            pass_fds=(read_fd,),
            text=True,
            start_new_session=True,
        ) as process:
            try:
                assert process.stdin is not None
                process.stdin.write(data)
                process.stdin.close()
                deadline = monotonic() + 3
                while not ready.exists() and process.poll() is None and monotonic() < deadline:
                    sleep(0.01)
                assert ready.exists(), "Engine did not receive the UCI go command"
                engine_pid = int(ready.read_text(encoding="utf-8"))
                os.write(write_fd, b"cancel\n")
                assert process.wait(timeout=3) == 5
                assert (tmp_path / "engine-quit").exists()
                with pytest.raises(ProcessLookupError):
                    os.kill(engine_pid, 0)
                assert process.stdout is not None
                assert process.stdout.read() == ""
            finally:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
    finally:
        os.close(read_fd)
        os.close(write_fd)
