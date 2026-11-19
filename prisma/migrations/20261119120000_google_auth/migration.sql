-- Sign in with Google: stable Google account id (token `sub`) on users.

-- AlterTable
ALTER TABLE "users" ADD COLUMN "googleId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "users_googleId_key" ON "users"("googleId");
