import json
import os
import shutil
import signal
import subprocess
import sys
from pathlib import Path
from time import monotonic, sleep

import pytest

FIXTURES = Path(__file__).parent / "fixtures"


def write_engine(tmp_path: Path) -> Path:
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
    return executable


@pytest.mark.parametrize("puzzle", [False, True])
@pytest.mark.parametrize("parent_lost", [False, True])
def test_cli_cancels_active_uci_search_and_waits_for_engine_exit(
    tmp_path: Path, puzzle: bool, parent_lost: bool
) -> None:
    executable = write_engine(tmp_path)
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
                if parent_lost:
                    os.close(write_fd)
                    write_fd = -1
                else:
                    os.write(write_fd, b"cancel\n")
                assert process.wait(timeout=3) == 5
                assert (tmp_path / "engine-quit").exists() is not parent_lost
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
        if write_fd >= 0:
            os.close(write_fd)


def test_cli_can_complete_with_parent_control_channel_open() -> None:
    read_fd, write_fd = os.pipe()
    try:
        completed = subprocess.run(
            [
                sys.executable,
                "-I",
                "-m",
                "chessreplay_analysis.cli",
                "--puzzle-json",
                "--control-fd",
                str(read_fd),
            ],
            pass_fds=(read_fd,),
            input=json.dumps(
                {
                    "version": 1,
                    "operation": "check_move",
                    "fen": "rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1",
                    "color": "white",
                    "move": "e2e4",
                }
            ).encode(),
            capture_output=True,
            timeout=3,
            check=False,
        )
        assert completed.returncode == 0
        assert json.loads(completed.stdout)["legal"]
    finally:
        os.close(read_fd)
        os.close(write_fd)


def test_sigkill_of_node_parent_closes_analyzer_and_engine(tmp_path: Path) -> None:
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js is required for the parent-loss harness")
    engine = write_engine(tmp_path)
    script = """
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
const [python, pgndata, engine] = process.argv.slice(1);
const child = spawn(python, ['-I', '-m', 'chessreplay_analysis.cli',
  '--stockfish', engine, '--control-fd', '3', '--timeout-seconds', '10'],
  { stdio: ['pipe', 'inherit', 'inherit', 'pipe'], detached: true });
writeFileSync('python-pid', String(child.pid));
child.stdin.end(readFileSync(pgndata));
"""
    ready = tmp_path / "engine-pid"
    finished = False
    with subprocess.Popen(
        [
            node,
            "--input-type=module",
            "-e",
            script,
            sys.executable,
            str(FIXTURES / "short-mate.pgn"),
            str(engine),
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        cwd=tmp_path,
    ) as parent:
        try:
            deadline = monotonic() + 4
            while not ready.exists() and parent.poll() is None and monotonic() < deadline:
                sleep(0.01)
            assert ready.exists(), "Engine did not start UCI search"
            engine_pid = int(ready.read_text(encoding="utf-8"))
            parent.kill()
            stdout, stderr = parent.communicate(timeout=3)
            assert parent.returncode == -signal.SIGKILL
            assert stdout == stderr == b""
            with pytest.raises(ProcessLookupError):
                os.kill(engine_pid, 0)
            finished = True
        finally:
            pidfile = tmp_path / "python-pid"
            if not finished and pidfile.exists():
                try:
                    os.killpg(int(pidfile.read_text(encoding="utf-8")), signal.SIGKILL)
                except ProcessLookupError:
                    pass
            if parent.poll() is None:
                parent.kill()


def test_parent_loss_before_input_prevents_engine_initialization() -> None:
    read_fd, write_fd = os.pipe()
    os.close(write_fd)
    try:
        completed = subprocess.run(
            [sys.executable, "-I", "-m", "chessreplay_analysis.cli", "--control-fd", str(read_fd)],
            pass_fds=(read_fd,),
            input=(FIXTURES / "short-mate.pgn").read_bytes(),
            capture_output=True,
            timeout=3,
            check=False,
        )
        assert completed.returncode == 5
        assert completed.stdout == b""
    finally:
        os.close(read_fd)
