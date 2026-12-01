import { Injectable } from '@nestjs/common';
import { Staff, StaffRole, StaffStatus } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import {
  RefreshInvalidException,
  InvalidCredentialsException,
  LoginLockedException,
  PasswordIncorrectException,
} from '../auth/auth.errors';
import { SessionClient, TokensService } from '../auth/tokens.service';
import { effectivePermissions } from './admin.permissions';
import {
  StaffDeactivatedException,
  StaffPasswordReusedException,
} from './admin.errors';

const MAX_FAILURES = 5;
const FAILURE_WINDOW_SECONDS = 15 * 60;

export function staffProfile(staff: Staff & { role: StaffRole }) {
  return {
    id: staff.id,
    fullName: staff.fullName,
    email: staff.email,
    phone: staff.phone,
    roleName: staff.role.name,
    isSuperAdmin: staff.role.isSystem,
    permissions: effectivePermissions(staff.role),
    mustChangePassword: staff.mustChangePassword,
  };
}

/** Sign-in for Repose employees. Buyers and sellers never pass through here. */
@Injectable()
export class StaffAuthService {
  private dummyHash?: Promise<string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly tokens: TokensService,
  ) {}

  private payload(staffId: string) {
    return { sub: staffId, role: 'STAFF', typ: 'staff' as const };
  }

  private find(where: { id: string } | { email: string }) {
    return this.prisma.staff.findUnique({ where, include: { role: true } });
  }

  async login(email: string, password: string, client?: SessionClient) {
    const failKey = `staff:login-fail:${email}`;
    if (Number((await this.redis.get(failKey)) ?? 0) >= MAX_FAILURES) {
      throw new LoginLockedException(FAILURE_WINDOW_SECONDS);
    }

    const staff = await this.find({ email });
    // Always compare once, so timing doesn't reveal whether the account exists.
    this.dummyHash ??= bcrypt.hash('not-a-real-password', 12);
    const ok = await bcrypt.compare(
      password,
      staff?.passwordHash ?? (await this.dummyHash),
    );
    if (!staff || !ok) {
      const count = await this.redis.incr(failKey);
      if (count === 1) {
        await this.redis.expire(failKey, FAILURE_WINDOW_SECONDS);
      }
      throw new InvalidCredentialsException();
    }
    if (staff.status !== StaffStatus.ACTIVE) {
      throw new StaffDeactivatedException();
    }

    await this.redis.del(failKey);
    await this.prisma.staff.update({
      where: { id: staff.id },
      data: { lastLoginAt: new Date() },
    });
    const pair = await this.tokens.issueTokenPair(
      this.payload(staff.id),
      client,
    );
    return { ...pair, staff: staffProfile(staff) };
  }

  async refresh(presented: string, client?: SessionClient) {
    let profile: ReturnType<typeof staffProfile> | undefined;
    const pair = await this.tokens.rotate(
      presented,
      async (id) => {
        const staff = await this.find({ id });
        if (!staff || staff.status !== StaffStatus.ACTIVE) {
          throw new RefreshInvalidException();
        }
        profile = staffProfile(staff);
        return this.payload(id);
      },
      client,
    );
    return { ...pair, staff: profile! };
  }

  logout(presented: string) {
    return this.tokens.revoke(presented);
  }

  async me(id: string) {
    const staff = await this.find({ id });
    if (!staff) throw new RefreshInvalidException();
    return staffProfile(staff);
  }

  /** Ends every session, then signs this device in again. */
  async changePassword(
    id: string,
    currentPassword: string,
    newPassword: string,
    client?: SessionClient,
  ) {
    const staff = await this.find({ id });
    if (!staff || !(await bcrypt.compare(currentPassword, staff.passwordHash))) {
      throw new PasswordIncorrectException();
    }
    if (currentPassword === newPassword) {
      throw new StaffPasswordReusedException();
    }
    const updated = await this.prisma.staff.update({
      where: { id },
      data: {
        passwordHash: await bcrypt.hash(newPassword, 12),
        mustChangePassword: false,
      },
      include: { role: true },
    });
    await this.tokens.revokeAll(id);
    const pair = await this.tokens.issueTokenPair(this.payload(id), client);
    return { ...pair, staff: staffProfile(updated) };
  }
}
