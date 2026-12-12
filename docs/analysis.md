# Chess analysis

## Python analysis prototype

The standalone analyzer accepts one completed standard-chess PGN and emits mistake candidates. It runs locally and is independent of the REST API and database.

### Install Python and Stockfish

Use Python 3.14. On macOS with Homebrew:

```sh
brew install python@3.14 stockfish
```

On Linux, use a Python 3.14 installation with `venv` support. If your distro does not package it, use a [Python 3.14 release](https://www.python.org/downloads/) and follow the build instructions in its source archive. Install Stockfish from your package manager, for example `sudo apt install stockfish` on Debian or Ubuntu, or use the [official Linux binary](https://stockfishchess.org/download/) for your CPU. If the binary is outside `PATH`, pass its path with `--stockfish` or set `STOCKFISH_PATH`. The prototype was tested with Stockfish 19.

From the repository root:

```sh
cd analysis
python3.14 -m venv .venv
source .venv/bin/activate
python -m pip install -c constraints.txt -e '.[dev]'
```

The editable install exposes `chessreplay-analyze` while keeping the source in the working tree. Direct dependencies and tool configuration are in `pyproject.toml`, and `constraints.txt` pins the resolved dependency versions.

### Run the analyzer

From the activated environment in `analysis/`:

```sh
chessreplay-analyze tests/fixtures/opera.pgn --side black --depth 12 --threshold-cp 150
cat tests/fixtures/short-mate.pgn | chessreplay-analyze --max-positions 7 -
chessreplay-analyze tests/fixtures/opera.pgn --player 'Paul Morphy' --max-positions 5
/usr/bin/time -p chessreplay-analyze tests/fixtures/opera.pgn --side black > /tmp/chessreplay-opera.json
```

Example PGN input:

```pgn
[White "Maple Knight"]
[Black "River Bishop"]
[Result "1-0"]

1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0
```

Without a side or player, the analyzer checks both colors. `--player` matches exactly one PGN name after trimming and case folding. `--max-positions` counts only positions selected by that filter and starts at the beginning of the game.

| CLI flag | JSON setting | Default |
| --- | --- | --- |
| `--depth` | `depth` | 12 plies of engine search |
| `--time-seconds` | `time_seconds` | 0.25 seconds of engine search per alternative |
| `--timeout-seconds` | `timeout_seconds` | 5 seconds for UCI operations, plus the search budget for a move search |
| `--threshold-cp` | `threshold_cp` | 150 centipawns, inclusive |
| `--max-positions` | `max_positions` | 100 selected positions |
| `--threads` | `threads` | 1 engine thread |
| `--hash-mb` | `hash_mb` | 16 MiB for Stockfish's hash table |

### Version 1 JSON contract

Pass `--json-input` to read JSON from a file or stdin. A request requires `version: 1` and a PGN string. Optional fields are `side` (`white` or `black`), `player` (a PGN header name), and `settings` (an object containing the fields above). Choose one of `side` and `player`. CLI setting flags override the corresponding JSON values. The executable is configured outside JSON.

```sh
chessreplay-analyze --json-input <<'JSON'
{"version":1,"pgn":"[Result \"1-0\"]\n\n1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qxf7# 1-0","side":"black","settings":{"max_positions":3}}
JSON
```

Example stdout response for an analysis that found no candidates:

```json
{
  "version": 1,
  "engine_version": "Stockfish 19",
  "analyzed_positions": 1,
  "settings": {
    "depth": 12,
    "time_seconds": 0.25,
    "timeout_seconds": 5.0,
    "threshold_cp": 150,
    "max_positions": 1,
    "threads": 1,
    "hash_mb": 16
  },
  "mistakes": []
}
```

Each candidate includes `ply` (one-based within the input game), `move_number` (the pre-move FEN's fullmove number), `color`, `fen`, `played_move`, `best_move`, `best_evaluation`, `played_evaluation`, `centipawn_loss`, `principal_variation`, and `settings`. Moves and the best line are in UCI notation. Evaluations use the side to move. A centipawn evaluation looks like `{"kind":"cp","value":-262,"winning":null}`. A mate evaluation uses `kind: "mate"`, a signed distance in moves, and an explicit `winning` boolean, including for mate distance zero. Centipawn loss is null when either evaluation is mate.

The unrestricted search finds a best move. If the played move differs, a second search restricts the root to that move using the same depth and time budget. Losing a forced win by mate or newly allowing a forced loss by mate qualifies independently of the centipawn threshold. Changes in mate distance alone are ignored.

On success the process exits with code 0 and prints one JSON document. Errors go to stderr and leave stdout empty. Exit codes are 2 for invalid input or arguments, 3 for engine startup, protocol, or process failures, 4 for timeouts, and 130 for interruption during analysis.

`engine_version` is the UCI engine name, including the version reported by Stockfish. It is an additive field in the version 1 response.

### Test and limitations

```sh
ruff check .
ruff format --check .
mypy
pytest -m 'not integration'
STOCKFISH_PATH="$(command -v stockfish)" pytest -m integration
```

The engine integration tests skip when Stockfish is absent and `STOCKFISH_PATH` is unset. An explicitly configured missing binary fails the tests. Tests use local PGN fixtures and never call Chess.com.

Searching every position can be CPU-intensive. A position needs one or two searches, each bounded by the search budget plus its timeout allowance. UCI startup, configuration, and shutdown add their own overhead. Hash size limits the main hash table, while total engine memory includes binaries, evaluation assets, and other overhead. A strict whole-game wall-clock limit is not implemented.

Time-limited searches can reach different depths on different hardware. Engine version, hash reuse, and search limits can change candidates. The analyzer accepts standard-chess main lines, including a valid starting FEN, and skips PGN comments and side variations for analysis. It uses a heuristic for significant score changes and does not validate candidate suitability as a puzzle.
