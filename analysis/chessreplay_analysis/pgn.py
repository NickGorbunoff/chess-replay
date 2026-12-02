import re
from collections.abc import Iterator
from dataclasses import dataclass
from io import StringIO

import chess
import chess.pgn


class InputError(ValueError):
    """Invalid analyzer input."""


_TAG = re.compile(r'\[\s*([A-Za-z0-9_]+)\s+"(?:[^"\\\r\n]|\\["\\])*"\s*\]')
_IGNORED = re.compile(r"\s+|\{[^}]*\}|;[^\n]*|^%[^\n]*", re.MULTILINE)
_MOVE_TOKEN = re.compile(
    r"1/2-1/2|1-0|0-1|\*|\d+\.(?:\.\.)?|\.\.\.|\$\d+|[!?]{1,2}|[()]"
    r"|(?:O-O(?:-O)?|0-0(?:-0)?|[NBKRQ]?[a-h]?[1-8]?x?[a-h][1-8](?:=?[NBRQ])?)[+#]?"
    r"(?=$|[\s{;()$!?])"
)
_RESULTS = {"1-0", "0-1", "1/2-1/2", "*"}


class _GameBuilder(chess.pgn.GameBuilder[chess.pgn.Game]):
    def handle_error(self, error: Exception) -> None:
        raise InputError(f"Illegal or malformed PGN move: {error}") from error


def _validated_pgn(text: str) -> tuple[str, str]:
    # The library's parser is forgiving. Check that the entire input is tokenized first.
    text = text.removeprefix("\ufeff")
    tags: dict[str, str] = {}
    movetext: list[str] = []
    position = 0
    variation_depth = 0
    result = None
    while position < len(text):
        if ignored := _IGNORED.match(text, position):
            position = ignored.end()
            continue
        if not movetext and (tag := _TAG.match(text, position)):
            name = tag[1]
            if name in tags:
                raise InputError(f"Duplicate PGN header: {name}")
            tags[name] = tag[0]
            position = tag.end()
            continue
        token = _MOVE_TOKEN.match(text, position)
        if result is not None or not token:
            raise InputError(f"Unexpected PGN content at character {position + 1}")
        value = token[0]
        if value == "(":
            variation_depth += 1
        elif value == ")":
            variation_depth -= 1
            if variation_depth < 0:
                raise InputError("Unmatched PGN variation")
        elif value in _RESULTS:
            if variation_depth:
                raise InputError("PGN result must be at the end of the main line")
            result = value
        movetext.append(value)
        position = token.end()

    if result is None or result == "*" or variation_depth:
        raise InputError("Expected one completed PGN game with a final result")
    return "\n".join(tags.values()) + "\n\n" + " ".join(movetext), result


def parse_game(text: str) -> chess.pgn.Game:
    normalized, result = _validated_pgn(text)
    game = chess.pgn.read_game(StringIO(normalized), Visitor=_GameBuilder)
    if game is None or not game.variations:
        raise InputError("The PGN game must contain moves")
    if game.headers.get("Result") != result:
        raise InputError("PGN Result header does not match the final result")

    board = game.board()
    if type(board) is not chess.Board or board.chess960:
        raise InputError("Only standard chess is supported")
    if not board.is_valid():
        raise InputError("Invalid PGN starting position")
    for move in game.mainline_moves():
        if not move or not board.is_legal(move) or board.is_game_over():
            raise InputError("PGN contains an illegal move or continues after the game ended")
        board.push(move)
    outcome = board.outcome()
    if outcome is not None and outcome.result() != result:
        raise InputError("PGN result contradicts the final board position")
    return game


@dataclass(frozen=True)
class Position:
    ply: int
    board: chess.Board
    played_move: chess.Move


def positions(game: chess.pgn.Game, side: chess.Color | None = None) -> Iterator[Position]:
    board = game.board()
    for ply, move in enumerate(game.mainline_moves(), start=1):
        if side is None or board.turn == side:
            yield Position(ply, board.copy(), move)
        board.push(move)


def player_side(game: chess.pgn.Game, player: str) -> chess.Color:
    target = player.strip().casefold()
    matches = [
        color
        for header, color in [("White", chess.WHITE), ("Black", chess.BLACK)]
        if target and game.headers[header].strip().casefold() == target
    ]
    if len(matches) != 1:
        raise InputError("Player must match exactly one White or Black PGN header")
    return matches[0]
