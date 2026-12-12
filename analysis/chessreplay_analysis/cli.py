import argparse
import json
import os
import sys
from dataclasses import asdict
from pathlib import Path

from .analyzer import analyze
from .cancellation import AnalysisCancelled, Cancellation
from .engine import EngineFailure, EngineTimeout
from .pgn import InputError, parse_game, player_side
from .puzzles import puzzle_request
from .settings import read_settings


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Analyze one completed standard chess game")
    parser.add_argument("input", nargs="?", default="-", help="Input file, or - for stdin")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--json-input", action="store_true", help="Read a versioned analysis request")
    mode.add_argument("--puzzle-json", action="store_true", help="Read a version 1 puzzle request")
    parser.add_argument("--stockfish", default=os.getenv("STOCKFISH_PATH", "stockfish"))
    parser.add_argument("--control-fd", type=int, help=argparse.SUPPRESS)
    selection = parser.add_mutually_exclusive_group()
    selection.add_argument("--side", choices=["white", "black"])
    selection.add_argument("--player", help="Match a White or Black PGN header")
    parser.add_argument("--depth", type=int)
    parser.add_argument("--time-seconds", type=float)
    parser.add_argument("--timeout-seconds", type=float)
    parser.add_argument("--threshold-cp", type=int)
    parser.add_argument("--max-positions", type=int)
    parser.add_argument("--threads", type=int)
    parser.add_argument("--hash-mb", type=int)
    return parser


def _request(text: str) -> tuple[int, str, str | None, str | None, dict[str, object]]:
    try:
        value: object = json.loads(text)
    except ValueError as error:
        raise InputError("Invalid JSON request") from error
    if not isinstance(value, dict) or set(value) - {"version", "pgn", "side", "player", "settings"}:
        raise InputError("Expected a versioned JSON request object")
    version, pgn = value.get("version"), value.get("pgn")
    if type(version) is not int or version not in (1, 2) or not isinstance(pgn, str):
        raise InputError("Expected version 1 or 2 and a PGN string")
    side, player = value.get("side"), value.get("player")
    if side is not None and (not isinstance(side, str) or side not in ("white", "black")):
        raise InputError("side must be white or black")
    if player is not None and not isinstance(player, str):
        raise InputError("player must be a PGN player name")
    settings = value.get("settings", {})
    if not isinstance(settings, dict):
        raise InputError("settings must be an object")
    return version, pgn, side, player, settings


def main(argv: list[str] | None = None) -> int:
    args = _parser().parse_args(argv)
    cancellation = Cancellation()
    try:
        if args.control_fd is not None:
            cancellation.watch(args.control_fd)
        cancellation.check()
        text = (
            sys.stdin.read() if args.input == "-" else Path(args.input).read_text(encoding="utf-8")
        )
        cancellation.check()
        if args.puzzle_json:
            result = puzzle_request(text, args.stockfish, cancellation)
            output = json.dumps(asdict(result), allow_nan=False)
            cancellation.check()
            print(output)
            return 0
        version, pgn, side, player, values = (
            _request(text) if args.json_input else (1, text, None, None, {})
        )
        side, player = args.side or side, args.player if args.player is not None else player
        if side is not None and player is not None:
            raise InputError("Choose either a side or a player")
        for name in (
            "depth",
            "time_seconds",
            "timeout_seconds",
            "threshold_cp",
            "max_positions",
            "threads",
            "hash_mb",
        ):
            if (value := getattr(args, name)) is not None:
                values[name] = value
        settings = read_settings(values)
        game = parse_game(pgn)
        color = None if side is None else side == "white"
        if player is not None:
            color = player_side(game, player)
        analysis = analyze(
            game, args.stockfish, settings, color, cancellation, include_training=version == 2
        )
        payload = asdict(analysis)
        if version == 1:
            for mistake in payload["mistakes"]:
                mistake.pop("training")
        output = json.dumps(payload, allow_nan=False)
        cancellation.check()
    except (InputError, OSError, UnicodeError) as error:
        print(f"Input error: {error}", file=sys.stderr)
        return 2
    except EngineTimeout as error:
        if cancellation.requested:
            return 5
        print(f"Engine timeout: {error}", file=sys.stderr)
        return 4
    except EngineFailure as error:
        if cancellation.requested:
            return 5
        print(f"Engine error: {error}", file=sys.stderr)
        return 3
    except AnalysisCancelled:
        return 5
    except KeyboardInterrupt:
        print("Analysis interrupted", file=sys.stderr)
        return 130

    print(output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
