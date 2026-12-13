\set ON_ERROR_STOP on
BEGIN;
CREATE FUNCTION pg_temp.benchmark_uuid(text) RETURNS uuid LANGUAGE sql IMMUTABLE STRICT
RETURN overlay(overlay(md5($1) PLACING '4' FROM 13) PLACING '8' FROM 17)::uuid;

CREATE TEMP TABLE fixture ON COMMIT DROP AS
SELECT n, pg_temp.benchmark_uuid('game-' || n) AS game, pg_temp.benchmark_uuid('analysis-' || n) AS analysis,
       pg_temp.benchmark_uuid('generation-' || n) AS generation, pg_temp.benchmark_uuid('mistake-' || n) AS mistake,
       pg_temp.benchmark_uuid('puzzle-' || n) AS puzzle, pg_temp.benchmark_uuid('cycle-' || n) AS cycle,
       pg_temp.benchmark_uuid('benchmark-learner') AS learner,
       '2026-01-01 UTC'::timestamptz + n * interval '1 minute' AS stamp
FROM generate_series(:previous + 1, :size) AS n;

INSERT INTO "Learner" (id, "browserId", username, "updatedAt")
VALUES (pg_temp.benchmark_uuid('benchmark-learner'), '00000000-0000-4000-8000-000000000001', 'benchplayer', now())
ON CONFLICT DO NOTHING;

INSERT INTO "Game" (id, provider, "externalGameId", "sourceUrl", pgn, "whiteUsername", "blackUsername", "endedAt", "updatedAt")
SELECT game, 'chesscom', 'benchmark-' || n, 'https://www.chess.com/game/live/' || n,
       E'[Result "1-0"]\n\n1. e4 e5 2. Bc4 Nc6 3. Qh5 Nf6 4. Qh3 1-0',
       CASE WHEN n % 5 = 0 THEN 'benchplayer' ELSE 'otherwhite' END,
       'otherblack', stamp, stamp
FROM fixture;

INSERT INTO "Analysis" (id, "gameId", scope, fingerprint, status, "contractVersion", settings,
                        positions, "durationMs", "startedAt", "completedAt", "attemptId", "leaseUntil")
SELECT analysis, game, 'BOTH', 'benchmark', 'COMPLETED', 2, '{}', 7, 100, stamp, stamp, cycle, stamp
FROM fixture;

INSERT INTO "Mistake" (id, "analysisId", ply, "moveNumber", color, fen, "playedMove", "bestMove",
                       "bestEvaluation", "playedEvaluation", "principalVariation")
SELECT mistake, analysis, 7, 4, 'WHITE',
       'r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - 4 4',
       'h5h3', 'h5f7', '{"kind":"mate","value":1,"winning":true}', '{"kind":"cp","value":0,"winning":null}', ARRAY['h5f7']
FROM fixture;

INSERT INTO "Puzzle" (id, "mistakeId", fingerprint, status, "initialFen", color, "playedMove", solution,
                      "principalVariation", settings, "engineVersion", "attemptId", "leaseUntil")
SELECT f.puzzle, m.id, 'training-exercise-v1', 'READY', m.fen, m.color, m."playedMove",
       m."bestMove", m."principalVariation", '{"version":1}', 'synthetic', cycle, stamp
FROM fixture f JOIN "Mistake" m ON m.id = f.mistake;

INSERT INTO "BackgroundOperation" (id, "analysisId", kind, status, revision, "createdAt", "startedAt",
                                   "completedAt", "dispatchAt", "totalCount", "lastPly")
SELECT generation, analysis, 'GENERATION'::"OperationKind", 'COMPLETED'::"OperationStatus", '0.1.0', stamp, stamp, stamp, stamp, 1, 7
FROM fixture
UNION ALL
SELECT pg_temp.benchmark_uuid('operation-' || n), analysis, 'ANALYSIS'::"OperationKind", 'COMPLETED'::"OperationStatus",
       '0.1.0', stamp, stamp, stamp, stamp, 0, 0 FROM fixture;

INSERT INTO "GenerationItem" ("operationId", ply, outcome, "puzzleId")
SELECT generation, 7, 'CREATED', puzzle FROM fixture;

INSERT INTO "PuzzleReview" (id, "learnerId", "puzzleId", "cycleId", stage, "nextReviewAt", "updatedAt")
SELECT pg_temp.benchmark_uuid('review-' || n), learner, puzzle, cycle, 1,
       CASE WHEN n % 40 = 0 THEN '2099-01-01 UTC'::timestamptz ELSE stamp END, stamp
FROM fixture WHERE n % 20 = 0;

INSERT INTO "PuzzleAttempt" (id, "learnerId", "puzzleId", "idempotencyKey", move, outcome,
                             "attemptedAt", "stageAfter", "cycleAfter", "nextReviewAfter")
SELECT pg_temp.benchmark_uuid('attempt-' || n || '-' || i), learner, puzzle,
       pg_temp.benchmark_uuid('key-' || n || '-' || i), 'h5f7', 'CORRECT', stamp, 1, cycle, stamp
FROM fixture CROSS JOIN generate_series(1, 2) AS i WHERE n % 20 = 0;
COMMIT;
ANALYZE;
