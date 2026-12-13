# Training and explanations

## Training exercises

The version 2 game analysis first finds mistake candidates. For each candidate, Stockfish
discovers up to three strong moves with `MultiPV`. It then compares those moves, the played move,
and the original recommendation in one search with the original PGN history and a clean engine
search state. The comparison must provide complete scores at a common reported depth without upper or lower bounds.
Each search has a one-second limit. After 25 seconds of candidate assessment, any remaining
positions go directly to review.

An accepted centipawn move must be within 75 cp of the best compared move and improve on the
played move by the analysis threshold (150 cp by default). A forced win or avoidance of a forced
loss is evaluated separately from centipawns. Several verified strong moves can be accepted.
Each mistake keeps the comparison and its accepted UCI moves. If there are no confident answers,
its exercise is a review with the saved lines or the original analysis as a fallback.

Puzzle generation reads saved assessments and uses the existing python-chess
legality check for accepted moves. It does not run Stockfish another time.
Ambiguous and legacy positions remain review exercises. If the checker rejects
a saved answer as illegal, that position is recorded as rejected. An invalid
saved assessment is counted separately as a failed candidate. A temporary
database or process failure stops the attempt and retries the remaining work.
Committed exercises and counts remain available in the meantime.

## Persistent training

The NestJS Training module handles learner lookup, queue, attempts, statistics and
history. Its repository owns PostgreSQL access. The scheduler uses an injected
server clock and can be tested independently. The module reuses the saved exercise
and existing puzzle verifier. Stockfish is needed for generating exercises from
game analysis, and submitting an attempt uses the saved answers.

### Learner identity and storage

Each browser stores a random UUID in `localStorage`. The API resolves a learner
from that UUID and the selected, normalized Chess.com username. Switching back to a
profile in the same browser resumes its progress. PostgreSQL keeps progress across
API restarts. Clearing site data, opening another browser profile, or serving the
app from a different origin creates a new local identity. If browser storage is
unavailable, the UI warns that its temporary identity lasts only for the open page.

This local model provides no authentication or authorization. A public username
does not establish Chess.com account ownership. Anyone who obtains a learner ID
can access its progress through this API, and people sharing a browser profile
also share its local identity. Use the app on a trusted local network. An account
system can link existing learner IDs to an authenticated account through an
explicit linking step, with access checks on the server.

The migration adds `Learner`, append-only `PuzzleAttempt` history and one
`PuzzleReview` per learner and puzzle. A unique learner and key pair protects
idempotency, and review and attempt indexes support due lookups and history.
PostgreSQL stores times as `timestamptz`; the API serializes them in UTC. Deleting a
learner or source puzzle cascades to its attempts and review states. Importing
games does not depend on learner identity.

### Review rules

| Result | Stage and next review |
| --- | --- |
| New puzzle | Stage 0, immediately available |
| First independent successful review | Stage 1, in 1 day |
| Second independent successful review | Stage 2, in 3 days |
| Third independent successful review | Stage 3, in 7 days |
| Fourth independent successful review | Stage 4, mastered with no next date |
| Level 1 piece hint followed by a correct move | Keep the current stage and open a fresh cycle in 24 hours |
| Level 2 move or Level 3 explanation requested before solving | Reset to stage 0 at disclosure. An assisted solve opens a fresh cycle in 24 hours |
| Explain a completed successful attempt | Preserve the attempt, stage, and review date |
| Incorrect legal move | Stage 0, due immediately |
| Legal move with no saved assessment | Recorded as `UNRATED`. Existing stage and due date are preserved. A first such attempt keeps the puzzle immediately due at stage 0. |

Each day is 24 hours measured from the time of the successful attempt. A review
is due at its exact scheduled instant and remains due until the player succeeds.
Progress labels use the browser's locale for display. Invalid or illegal moves and
failed writes do not record attempts. If the connection breaks after a commit,
retry the same payload and key to recover the saved result.

Skipping advances only the current UI session and leaves the exercise available on
the next queue refresh. Free practice uses `POST /puzzles/:id/check` without
recording attempts or advancing reviews. This is how players can practice future,
mastered, and review-only exercises.

## Progressive hints and move explanations

Scheduled training offers three explicit levels. **Hint** highlights the
starting square of the stored canonical accepted move. **Show best move**
adds an arrow and any required promotion. **Explain why** shows SAN,
available engine evaluations, and the playable part of the verified line.
There is no automatic disclosure after a wrong move.

### Assistance lifecycle

`PuzzleHint` records the highest level and the first request time for each
level per learner, puzzle, and cycle. An internal sentinel represents an
unattempted puzzle. The first wrong or unrated move attaches its hint record
to the resulting cycle UUID. Older attempts default to level 0. The attempt
response and history include the highest level present when the move committed.

Hint writes and move submissions serialize using the existing learner row
lock. A hint that commits first affects the move. If the solve commits first,
a pre-solve hint request for that cycle returns 409. Content is prepared before
the transaction and returned after committing the receipt. A failed
computation, rejected request, or detected disconnect before commit leaves
no receipt. If connectivity fails after commit, the browser may miss the
response. Retry the same level to recover the content without recording it
twice. Queue reloads show the saved level, but require a new explicit request
before showing any hint content.

Levels 2 and 3 reset the stage even when the learner skips after revealing the
move. Wrong moves still keep the current cycle due and reset the stage.
Correct assisted moves close that cycle and schedule a new independent cycle
24 hours later. A Level 1 solve keeps the previous stage. Levels 2 and 3 leave
it at zero. Requests with a successful attempt ID can explain that solution
after the fact without changing its score or counting as hint use.

### Explanation provider

Stockfish supplies scores, recommendations, and candidate variations.
ChessReplay generates the human-readable text using deterministic templates.
The versioned context includes FEN, player color, original and canonical UCI
moves, their matching saved evaluations and lines, source engine settings and
version when available, and comparable centipawn loss. Scores retain the
perspective of the player to move. Mate scores stay separate from centipawns.
Legacy positions can omit evaluation details or a continuation.

Levels 1 and 2 use PostgreSQL data only. Level 3 uses the existing version 1
`--puzzle-json` protocol with operation `explain_facts` to validate and replay
both lines through python-chess. It validates the returned facts, applies the
existing subprocess limits, and uses the existing analyzer slot limit. There
is no open transaction during execution. The worker and Stockfish are not
needed for a hint on an already-generated puzzle.

The Python component computes SAN, captures, promotion, castling, en passant,
checks, checkmate, material change, and attacker/defender squares. The
provider describes observable facts such as a capture in a saved line or an
immediate mate. It does not infer a hanging piece, fork, pin, or a strategic
cause from attack geometry. When evidence cannot explain the preference, it
explicitly says so. Material points use conventional piece values. They are
separate from the engine score. Replay shows at most eight legal half-moves.

`ExplanationProvider` accepts this typed context and returns validated
`ChessExplanation` v1. Nest injects `DeterministicExplanationProvider`. A future
Ollama or OpenAI integration can provide another implementation behind that
interface and validate it against the same source facts and output contract.
Those integrations are separate tasks. ChessReplay currently needs no
external AI service or API key. Explanation rendering is inexpensive, so it
is regenerated on request without a cache or an additional queue.
