-- CreateEnum
CREATE TYPE "WalletTxStatus" AS ENUM ('PENDING', 'COMPLETED', 'FAILED');

-- CreateEnum
CREATE TYPE "DisputeResolution" AS ENUM ('REFUND_BUYER', 'PAY_SELLER');

-- AlterTable
ALTER TABLE "orders" ADD COLUMN     "disputeResolution" "DisputeResolution",
ADD COLUMN     "disputeResolvedAt" TIMESTAMP(3),
ADD COLUMN     "disputeResolvedById" TEXT,
ADD COLUMN     "disputeResolutionNote" TEXT;

-- AlterTable
ALTER TABLE "wallet_transactions" ADD COLUMN     "status" "WalletTxStatus" NOT NULL DEFAULT 'COMPLETED',
ADD COLUMN     "providerRef" TEXT;

-- CreateTable
CREATE TABLE "admin_activities" (
    "id" TEXT NOT NULL,
    "actorId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "targetType" TEXT NOT NULL,
    "targetId" TEXT,
    "details" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "admin_activities_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "wallet_transactions_type_status_idx" ON "wallet_transactions"("type", "status");

-- CreateIndex
CREATE INDEX "wallet_transactions_referenceOrderId_idx" ON "wallet_transactions"("referenceOrderId");

-- CreateIndex
CREATE INDEX "admin_activities_createdAt_idx" ON "admin_activities"("createdAt");

-- CreateIndex
CREATE INDEX "admin_activities_targetType_targetId_idx" ON "admin_activities"("targetType", "targetId");
