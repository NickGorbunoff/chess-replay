ALTER TABLE "Mistake" ADD COLUMN "training" JSONB;

ALTER TYPE "PuzzleStatus" ADD VALUE 'REVIEW';

ALTER TABLE "Puzzle" DROP CONSTRAINT "Puzzle_outcome_check",
ADD CONSTRAINT "Puzzle_outcome_check" CHECK (
    ("status" = 'READY' AND "solution" IS NOT NULL AND "engineVersion" IS NOT NULL AND "rejectionReason" IS NULL)
    OR ("status" = 'REJECTED' AND "solution" IS NULL AND "engineVersion" IS NULL AND "rejectionReason" IS NOT NULL)
    OR ("status" = 'VALIDATING' AND "solution" IS NULL AND "engineVersion" IS NULL AND "rejectionReason" IS NULL)
    OR ("status"::text = 'REVIEW' AND "solution" IS NULL AND "rejectionReason" IS NULL)
);
