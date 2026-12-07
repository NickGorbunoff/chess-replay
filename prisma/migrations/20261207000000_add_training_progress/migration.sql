-- CreateEnum
CREATE TYPE "AttemptOutcome" AS ENUM ('CORRECT', 'INCORRECT', 'UNRATED');

-- CreateTable
CREATE TABLE "Learner" (
    "id" UUID NOT NULL,
    "browserId" UUID NOT NULL,
    "username" TEXT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Learner_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PuzzleAttempt" (
    "id" UUID NOT NULL,
    "learnerId" UUID NOT NULL,
    "puzzleId" UUID NOT NULL,
    "idempotencyKey" UUID NOT NULL,
    "requestCycleId" UUID,
    "move" TEXT NOT NULL,
    "outcome" "AttemptOutcome" NOT NULL,
    "attemptedAt" TIMESTAMPTZ(3) NOT NULL,
    "stageAfter" INTEGER NOT NULL,
    "cycleAfter" UUID NOT NULL,
    "nextReviewAfter" TIMESTAMPTZ(3),

    CONSTRAINT "PuzzleAttempt_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PuzzleReview" (
    "id" UUID NOT NULL,
    "learnerId" UUID NOT NULL,
    "puzzleId" UUID NOT NULL,
    "cycleId" UUID NOT NULL,
    "stage" INTEGER NOT NULL,
    "nextReviewAt" TIMESTAMPTZ(3),
    "lastReviewedAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "PuzzleReview_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Learner_browserId_username_key" ON "Learner"("browserId", "username");

-- CreateIndex
CREATE INDEX "PuzzleAttempt_learnerId_attemptedAt_id_idx" ON "PuzzleAttempt"("learnerId", "attemptedAt", "id");

-- CreateIndex
CREATE INDEX "PuzzleAttempt_puzzleId_idx" ON "PuzzleAttempt"("puzzleId");

-- CreateIndex
CREATE UNIQUE INDEX "PuzzleAttempt_learnerId_idempotencyKey_key" ON "PuzzleAttempt"("learnerId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "PuzzleReview_learnerId_nextReviewAt_puzzleId_idx" ON "PuzzleReview"("learnerId", "nextReviewAt", "puzzleId");

-- CreateIndex
CREATE INDEX "PuzzleReview_puzzleId_idx" ON "PuzzleReview"("puzzleId");

-- CreateIndex
CREATE UNIQUE INDEX "PuzzleReview_learnerId_puzzleId_key" ON "PuzzleReview"("learnerId", "puzzleId");

-- AddForeignKey
ALTER TABLE "PuzzleAttempt" ADD CONSTRAINT "PuzzleAttempt_learnerId_fkey" FOREIGN KEY ("learnerId") REFERENCES "Learner"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PuzzleAttempt" ADD CONSTRAINT "PuzzleAttempt_puzzleId_fkey" FOREIGN KEY ("puzzleId") REFERENCES "Puzzle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PuzzleReview" ADD CONSTRAINT "PuzzleReview_learnerId_fkey" FOREIGN KEY ("learnerId") REFERENCES "Learner"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PuzzleReview" ADD CONSTRAINT "PuzzleReview_puzzleId_fkey" FOREIGN KEY ("puzzleId") REFERENCES "Puzzle"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Learner" ADD CONSTRAINT "Learner_normalized_username_check"
    CHECK ("username" ~ '^[a-z0-9_-]+$');

ALTER TABLE "PuzzleReview" ADD CONSTRAINT "PuzzleReview_stage_due_check"
    CHECK ("stage" BETWEEN 0 AND 4 AND ("stage" = 4) = ("nextReviewAt" IS NULL));

ALTER TABLE "PuzzleAttempt" ADD CONSTRAINT "PuzzleAttempt_stage_due_check"
    CHECK ("stageAfter" BETWEEN 0 AND 4 AND ("stageAfter" = 4) = ("nextReviewAfter" IS NULL));
