-- CreateEnum
CREATE TYPE "AnalysisStatus" AS ENUM ('RUNNING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "AnalysisScope" AS ENUM ('BOTH', 'WHITE', 'BLACK');

-- CreateEnum
CREATE TYPE "PlayerColor" AS ENUM ('WHITE', 'BLACK');

-- CreateTable
CREATE TABLE "Analysis" (
    "id" UUID NOT NULL,
    "gameId" UUID NOT NULL,
    "scope" "AnalysisScope" NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "status" "AnalysisStatus" NOT NULL,
    "engineVersion" TEXT,
    "contractVersion" INTEGER NOT NULL,
    "settings" JSONB NOT NULL,
    "positions" INTEGER,
    "durationMs" INTEGER,
    "failureCode" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "startedAt" TIMESTAMPTZ(3) NOT NULL,
    "completedAt" TIMESTAMPTZ(3),
    "attemptId" UUID NOT NULL,
    "leaseUntil" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "Analysis_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Mistake" (
    "id" UUID NOT NULL,
    "analysisId" UUID NOT NULL,
    "ply" INTEGER NOT NULL,
    "moveNumber" INTEGER NOT NULL,
    "color" "PlayerColor" NOT NULL,
    "fen" TEXT NOT NULL,
    "playedMove" TEXT NOT NULL,
    "bestMove" TEXT NOT NULL,
    "bestEvaluation" JSONB NOT NULL,
    "playedEvaluation" JSONB NOT NULL,
    "centipawnLoss" INTEGER,
    "principalVariation" TEXT[],

    CONSTRAINT "Mistake_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Analysis_gameId_createdAt_id_idx" ON "Analysis"("gameId", "createdAt", "id");

-- CreateIndex
CREATE UNIQUE INDEX "Analysis_gameId_scope_fingerprint_key" ON "Analysis"("gameId", "scope", "fingerprint");

-- CreateIndex
CREATE UNIQUE INDEX "Mistake_analysisId_ply_key" ON "Mistake"("analysisId", "ply");

-- AddForeignKey
ALTER TABLE "Analysis" ADD CONSTRAINT "Analysis_gameId_fkey" FOREIGN KEY ("gameId") REFERENCES "Game"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Mistake" ADD CONSTRAINT "Mistake_analysisId_fkey" FOREIGN KEY ("analysisId") REFERENCES "Analysis"("id") ON DELETE CASCADE ON UPDATE CASCADE;
