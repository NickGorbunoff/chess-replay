-- CreateEnum
CREATE TYPE "OperationKind" AS ENUM ('ANALYSIS', 'GENERATION');

-- CreateEnum
CREATE TYPE "OperationStatus" AS ENUM ('QUEUED', 'RUNNING', 'RETRYING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "GenerationOutcome" AS ENUM ('CREATED', 'EXISTING', 'REJECTED', 'FAILED');

-- AlterTable
ALTER TABLE "Analysis" ADD COLUMN     "engineIdentity" TEXT;

-- CreateTable
CREATE TABLE "BackgroundOperation" (
    "id" UUID NOT NULL,
    "analysisId" UUID NOT NULL,
    "kind" "OperationKind" NOT NULL,
    "status" "OperationStatus" NOT NULL DEFAULT 'QUEUED',
    "revision" TEXT NOT NULL,
    "afterPly" INTEGER NOT NULL DEFAULT 0,
    "limit" INTEGER NOT NULL DEFAULT 0,
    "delivery" INTEGER NOT NULL DEFAULT 0,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "dispatchAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "owner" UUID,
    "leaseUntil" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3),
    "completedAt" TIMESTAMPTZ(3),
    "failureCode" TEXT,
    "totalCount" INTEGER NOT NULL DEFAULT 0,
    "lastPly" INTEGER NOT NULL DEFAULT 0,
    "nextAfterPly" INTEGER,

    CONSTRAINT "BackgroundOperation_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GenerationItem" (
    "operationId" UUID NOT NULL,
    "ply" INTEGER NOT NULL,
    "outcome" "GenerationOutcome" NOT NULL,
    "puzzleId" UUID,
    "review" BOOLEAN NOT NULL DEFAULT false,
    "reason" TEXT,

    CONSTRAINT "GenerationItem_pkey" PRIMARY KEY ("operationId","ply")
);

-- CreateIndex
CREATE INDEX "BackgroundOperation_status_dispatchAt_idx" ON "BackgroundOperation"("status", "dispatchAt");

-- CreateIndex
CREATE INDEX "BackgroundOperation_status_leaseUntil_idx" ON "BackgroundOperation"("status", "leaseUntil");

-- CreateIndex
CREATE UNIQUE INDEX "BackgroundOperation_analysisId_kind_afterPly_limit_key" ON "BackgroundOperation"("analysisId", "kind", "afterPly", "limit");

-- AddForeignKey
ALTER TABLE "BackgroundOperation" ADD CONSTRAINT "BackgroundOperation_analysisId_fkey" FOREIGN KEY ("analysisId") REFERENCES "Analysis"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GenerationItem" ADD CONSTRAINT "GenerationItem_operationId_fkey" FOREIGN KEY ("operationId") REFERENCES "BackgroundOperation"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Pre-queue in-flight requests cannot be resumed after this upgrade.
UPDATE "Analysis"
SET "status" = 'FAILED', "failureCode" = 'worker_interrupted', "completedAt" = CURRENT_TIMESTAMP
WHERE "status" = 'RUNNING';

ALTER TABLE "BackgroundOperation" ADD CONSTRAINT "BackgroundOperation_execution_check"
CHECK (
    "attempts" >= 0 AND "delivery" >= 0 AND "afterPly" >= 0
    AND "limit" BETWEEN 0 AND 10 AND "lastPly" >= "afterPly" AND "totalCount" >= 0
    AND ("kind" <> 'ANALYSIS' OR ("afterPly" = 0 AND "limit" = 0))
    AND (("status" = 'RUNNING' AND "owner" IS NOT NULL AND "leaseUntil" IS NOT NULL)
      OR ("status" <> 'RUNNING' AND "owner" IS NULL AND "leaseUntil" IS NULL))
    AND ("status" IN ('FAILED', 'COMPLETED')) = ("completedAt" IS NOT NULL)
);

ALTER TABLE "GenerationItem" ADD CONSTRAINT "GenerationItem_outcome_check"
CHECK ("ply" > 0 AND ("outcome" IN ('CREATED', 'EXISTING')) = ("puzzleId" IS NOT NULL));
