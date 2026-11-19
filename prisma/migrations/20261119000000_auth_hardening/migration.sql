-- Auth hardening: phone change OTP purpose + soft account deletion marker.

-- AlterEnum
ALTER TYPE "OtpPurpose" ADD VALUE 'CHANGE_PHONE';

-- AlterTable
ALTER TABLE "users" ADD COLUMN "deletedAt" TIMESTAMP(3);
