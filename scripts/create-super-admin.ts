/**
 * Creates a Super Admin, or resets one's password, when nobody can sign in to the
 * admin panel. Prints a temporary password that must be changed at first sign-in.
 *
 *   pnpm exec ts-node scripts/create-super-admin.ts ceo@company.ae "Full Name"
 */
import { PrismaClient, StaffStatus } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { temporaryPassword } from '../src/modules/admin/temporary-password';

async function main() {
  const [rawEmail, fullName] = process.argv.slice(2);
  const email = rawEmail?.trim().toLowerCase();
  if (!email?.includes('@') || !fullName?.trim()) {
    console.error('Usage: create-super-admin.ts <email> "<full name>"');
    process.exitCode = 1;
    return;
  }

  const prisma = new PrismaClient();
  try {
    const role = await prisma.staffRole.findFirstOrThrow({
      where: { isSystem: true },
    });
    const password = temporaryPassword();
    const data = {
      fullName: fullName.trim(),
      roleId: role.id,
      status: StaffStatus.ACTIVE,
      passwordHash: await bcrypt.hash(password, 12),
      mustChangePassword: true,
    };
    await prisma.staff.upsert({
      where: { email },
      create: { email, ...data },
      update: data,
    });
    console.log(`Super Admin ready: ${email}`);
    console.log(`Temporary password (shown once): ${password}`);
  } finally {
    await prisma.$disconnect();
  }
}

void main();
