-- CreateEnum
CREATE TYPE "StaffStatus" AS ENUM ('ACTIVE', 'DEACTIVATED');

-- CreateTable
CREATE TABLE "staff_roles" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "permissions" TEXT[] DEFAULT ARRAY[]::TEXT[],
    "isSystem" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_roles_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "staff" (
    "id" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "fullName" TEXT NOT NULL,
    "phone" TEXT,
    "passwordHash" TEXT NOT NULL,
    "roleId" TEXT NOT NULL,
    "status" "StaffStatus" NOT NULL DEFAULT 'ACTIVE',
    "mustChangePassword" BOOLEAN NOT NULL DEFAULT true,
    "lastLoginAt" TIMESTAMP(3),
    "createdById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "staff_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "staff_roles_name_key" ON "staff_roles"("name");
CREATE UNIQUE INDEX "staff_email_key" ON "staff"("email");
CREATE INDEX "staff_roleId_idx" ON "staff"("roleId");
CREATE INDEX "staff_status_createdAt_idx" ON "staff"("status", "createdAt");

-- AddForeignKey
ALTER TABLE "staff" ADD CONSTRAINT "staff_roleId_fkey" FOREIGN KEY ("roleId") REFERENCES "staff_roles"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Starting roles
INSERT INTO "staff_roles" ("id", "name", "description", "permissions", "isSystem", "updatedAt") VALUES
  ('00000000-0000-4000-8000-000000000001', 'Super Admin', 'Company heads. Everything, including staff and roles.', ARRAY[]::TEXT[], true, CURRENT_TIMESTAMP),
  ('00000000-0000-4000-8000-000000000002', 'Support', 'Helps buyers and sellers. No money actions.', ARRAY['dashboard:view','orders:view','customers:view','customers:suspend','listings:view','listings:moderate'], false, CURRENT_TIMESTAMP),
  ('00000000-0000-4000-8000-000000000003', 'Finance', 'Sales reports and disputes.', ARRAY['dashboard:view','orders:view','disputes:resolve','customers:view','finance:view','finance:export'], false, CURRENT_TIMESTAMP),
  ('00000000-0000-4000-8000-000000000004', 'Moderator', 'Reviews listings and reports.', ARRAY['dashboard:view','listings:view','listings:moderate','customers:view'], false, CURRENT_TIMESTAMP);

-- Move existing admin sign-ins to staff accounts, keeping their ids so the
-- activity log and dispute decisions still point at them.
INSERT INTO "staff" ("id", "email", "fullName", "phone", "passwordHash", "roleId", "mustChangePassword", "updatedAt")
SELECT "id", lower("email"), "fullName", "phone", "passwordHash",
       CASE WHEN "role" = 'ADMIN' THEN '00000000-0000-4000-8000-000000000001'
            ELSE '00000000-0000-4000-8000-000000000002' END,
       false, CURRENT_TIMESTAMP
FROM "users"
WHERE "role" IN ('ADMIN', 'SUPPORT') AND "status" = 'ACTIVE' AND "deletedAt" IS NULL
  AND "email" IS NOT NULL AND "passwordHash" IS NOT NULL;

-- Close the shop side of accounts that were only ever used to administer. An
-- account that has bought or sold stays a customer account.
UPDATE "users" u
SET "status" = 'BANNED', "deletedAt" = CURRENT_TIMESTAMP, "email" = NULL, "phone" = NULL,
    "passwordHash" = NULL, "googleId" = NULL
WHERE u."role" IN ('ADMIN', 'SUPPORT')
  AND EXISTS (SELECT 1 FROM "staff" s WHERE s."id" = u."id")
  AND NOT EXISTS (SELECT 1 FROM "listings" l WHERE l."sellerId" = u."id")
  AND NOT EXISTS (SELECT 1 FROM "orders" o WHERE o."buyerId" = u."id");

-- The shop no longer has staff roles.
UPDATE "users" SET "role" = 'USER' WHERE "role" <> 'USER';
