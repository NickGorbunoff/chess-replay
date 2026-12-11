-- AlterTable
ALTER TABLE "PuzzleAttempt" ADD COLUMN     "hintLevel" INTEGER NOT NULL DEFAULT 0;

-- CreateTable
CREATE TABLE "PuzzleHint" (
    "learnerId" UUID NOT NULL,
    "puzzleId" UUID NOT NULL,
    "cycleKey" UUID NOT NULL,
    "highest" INTEGER NOT NULL,
    "pieceAt" TIMESTAMPTZ(3),
    "moveAt" TIMESTAMPTZ(3),
    "explainedAt" TIMESTAMPTZ(3),

    CONSTRAINT "PuzzleHint_pkey" PRIMARY KEY ("learnerId","puzzleId","cycleKey")
);

-- CreateIndex
CREATE INDEX "PuzzleHint_puzzleId_idx" ON "PuzzleHint"("puzzleId");

-- AddForeignKey
ALTER TABLE "PuzzleHint" ADD CONSTRAINT "PuzzleHint_learnerId_fkey" FOREIGN KEY ("learnerId") REFERENCES "Learner"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PuzzleHint" ADD CONSTRAINT "PuzzleHint_puzzleId_fkey" FOREIGN KEY ("puzzleId") REFERENCES "Puzzle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "PuzzleAttempt" ADD CONSTRAINT "PuzzleAttempt_hintLevel_check"
CHECK ("hintLevel" BETWEEN 0 AND 3);

ALTER TABLE "PuzzleHint" ADD CONSTRAINT "PuzzleHint_highest_check"
CHECK ("highest" = CASE
    WHEN "explainedAt" IS NOT NULL THEN 3
    WHEN "moveAt" IS NOT NULL THEN 2
    WHEN "pieceAt" IS NOT NULL THEN 1
    ELSE 0
END AND "highest" BETWEEN 1 AND 3);
