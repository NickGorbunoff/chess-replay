-- CreateEnum
CREATE TYPE "PuzzleStatus" AS ENUM ('VALIDATING', 'READY', 'REJECTED');

-- CreateTable
CREATE TABLE "Puzzle" (
    "id" UUID NOT NULL,
    "mistakeId" UUID NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "status" "PuzzleStatus" NOT NULL,
    "initialFen" TEXT NOT NULL,
    "color" "PlayerColor" NOT NULL,
    "playedMove" TEXT NOT NULL,
    "solution" TEXT,
    "principalVariation" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "settings" JSONB NOT NULL,
    "engineVersion" TEXT,
    "rejectionReason" TEXT,
    "attemptId" UUID NOT NULL,
    "leaseUntil" TIMESTAMPTZ(3) NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Puzzle_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "Puzzle_outcome_check" CHECK (
        ("status" = 'READY' AND "solution" IS NOT NULL AND "engineVersion" IS NOT NULL AND "rejectionReason" IS NULL)
        OR ("status" = 'REJECTED' AND "solution" IS NULL AND "engineVersion" IS NULL AND "rejectionReason" IS NOT NULL)
        OR ("status" = 'VALIDATING' AND "solution" IS NULL AND "engineVersion" IS NULL AND "rejectionReason" IS NULL)
    )
);

-- CreateIndex
CREATE INDEX "Puzzle_status_id_idx" ON "Puzzle"("status", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Puzzle_mistakeId_fingerprint_key" ON "Puzzle"("mistakeId", "fingerprint");

-- AddForeignKey
ALTER TABLE "Puzzle" ADD CONSTRAINT "Puzzle_mistakeId_fkey" FOREIGN KEY ("mistakeId") REFERENCES "Mistake"("id") ON DELETE CASCADE ON UPDATE CASCADE;
