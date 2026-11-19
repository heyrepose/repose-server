import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpPurpose, Prisma, User } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { createHash } from 'crypto';
import type { AppConfig } from '../../config/configuration';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import {
  AccountSuspendedException,
  EmailRequiredException,
  EmailTakenException,
  EmailTokenInvalidException,
  GoogleConflictException,
  InvalidCredentialsException,
  LoginLockedException,
  OtpRateLimitedException,
  PasswordIncorrectException,
  PasswordNotSetException,
  PhoneNotVerifiedException,
  PhoneTakenException,
  ResetInvalidException,
  SessionNotFoundException,
} from './auth.errors';
import { EMAIL_DELIVERY, EmailDeliveryProvider } from './email/email-delivery.interface';
import { EmailTokenKind, EmailTokensService } from './email/email-tokens.service';
import { GoogleAuthService } from './google/google-auth.service';
import {
  classifyIdentifier,
  maskPhone,
  normalizeEmail,
  normalizePhone,
} from './identity.util';
import { OtpService } from './otp/otp.service';
import type { JwtPayload } from './strategies/jwt.strategy';
import { SessionClient, SessionInfo, TokenPair, TokensService } from './tokens.service';
import { generateUsername } from './username.util';

export interface AuthResult extends TokenPair {
  user: Pick<User, 'id' | 'fullName' | 'phone' | 'email' | 'username'>;
}

/** Consecutive wrong passwords per account before login is locked for the window. */
export const MAX_LOGIN_FAILURES = 10;
export const LOGIN_FAILURE_WINDOW_SECONDS = 15 * 60;

@Injectable()
export class AuthService {
  private dummyHash?: Promise<string>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly otp: OtpService,
    private readonly tokens: TokensService,
    private readonly redis: RedisService,
    private readonly emailTokens: EmailTokensService,
    @Inject(EMAIL_DELIVERY) private readonly mailer: EmailDeliveryProvider,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly google: GoogleAuthService,
  ) {}

  private toPayload(user: User): JwtPayload {
    return { sub: user.id, role: user.role, email: user.email, phone: user.phone };
  }

  // ───────────────────────────── Sign up / OTP ─────────────────────────────

  async signup(input: {
    phone?: string;
    email?: string;
    fullName: string;
    password?: string;
  }): Promise<{ userId: string; phoneVerificationRequired: boolean }> {
    const phone = input.phone ? normalizePhone(input.phone) : undefined;
    const email = input.email ? normalizeEmail(input.email) : undefined;

    if (phone) await this.assertPhoneAvailable(phone);
    if (email && (await this.findUserByEmail(email))) throw new EmailTakenException();

    const passwordHash = input.password ? await bcrypt.hash(input.password, 12) : null;
    const username = await this.allocateUsername(input.fullName);

    let user: User;
    try {
      user = await this.prisma.user.create({
        data: { phone, email, fullName: input.fullName, username, passwordHash },
      });
    } catch (e) {
      this.rethrowIfUnique(e);
      throw e;
    }

    if (phone) await this.otp.request(phone, OtpPurpose.SIGNUP);
    if (email) await this.sendEmailToken(user.id, email, 'VERIFY_EMAIL');

    return { userId: user.id, phoneVerificationRequired: Boolean(phone) };
  }

  async requestOtp(phone: string, purpose: OtpPurpose): Promise<number> {
    return this.otp.request(normalizePhone(phone), purpose);
  }

  async verifyOtp(
    phoneRaw: string,
    code: string,
    purpose: OtpPurpose,
    client?: SessionClient,
  ): Promise<AuthResult> {
    const phone = normalizePhone(phoneRaw);
    await this.otp.verify(phone, code, purpose);

    let user = await this.prisma.user.findUnique({ where: { phone } });
    if (!user && purpose === OtpPurpose.LOGIN) {
      throw new InvalidCredentialsException();
    }
    if (!user) {
      // Defensive: signup should have created the user; create a minimal one if not.
      user = await this.prisma.user.create({
        data: {
          phone,
          fullName: 'Repose User',
          username: await this.allocateUsername('user'),
          isPhoneVerified: true,
        },
      });
    } else {
      this.assertActive(user);
      user = await this.prisma.user.update({
        where: { id: user.id },
        data: { isPhoneVerified: true, lastActiveAt: new Date() },
      });
    }

    this.assertActive(user);
    const pair = await this.tokens.issueTokenPair(this.toPayload(user), client);
    return { ...pair, user: this.publicUser(user) };
  }

  // ───────────────────────────── Login / session ─────────────────────────────

  async login(
    identifierRaw: string,
    password: string,
    client?: SessionClient,
  ): Promise<AuthResult> {
    const identifier = classifyIdentifier(identifierRaw);
    const failKey = this.failKey(`${identifier.kind}:${identifier.value}`);
    await this.assertNotLocked(failKey);

    const user =
      identifier.kind === 'email'
        ? await this.findUserByEmail(identifier.value)
        : await this.prisma.user.findUnique({ where: { phone: identifier.value } });

    // Always run one bcrypt compare so response time doesn't reveal whether the account exists.
    const hash = user?.passwordHash ?? (await this.getDummyHash());
    const ok = await bcrypt.compare(password, hash);
    if (!user || !user.passwordHash || !ok) {
      await this.registerFailure(failKey);
      throw new InvalidCredentialsException();
    }
    await this.redis.del(failKey);

    this.assertActive(user);
    // A phone that was never verified must not be usable to sign in (squatting protection).
    if (user.phone && !user.isPhoneVerified) {
      throw new PhoneNotVerifiedException(maskPhone(user.phone));
    }

    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastActiveAt: new Date() },
    });

    const pair = await this.tokens.issueTokenPair(this.toPayload(user), client);
    return { ...pair, user: this.publicUser(user) };
  }

  /**
   * Sign in / sign up with a Google ID token.
   * 1. Known Google account (`googleId`) → that user.
   * 2. Otherwise an existing account with the same (Google-verified) email → link it.
   *    If that account's email was never verified, someone else may have registered it
   *    first with a password they know — so the password is wiped and sessions ended.
   * 3. Otherwise create a new account (no password, email already verified).
   */
  async loginWithGoogle(credential: string, client?: SessionClient): Promise<AuthResult> {
    const g = await this.google.verify(credential);
    const email = normalizeEmail(g.email);

    let user = await this.prisma.user.findUnique({ where: { googleId: g.sub } });

    if (!user) {
      const existing = await this.findUserByEmail(email);
      if (existing) {
        if (existing.googleId && existing.googleId !== g.sub) {
          throw new GoogleConflictException();
        }
        this.assertActive(existing);

        const data: Prisma.UserUpdateInput = { googleId: g.sub, isEmailVerified: true };
        if (!existing.isEmailVerified) {
          data.passwordHash = null;
          await this.tokens.endAllSessions(existing.id);
        }
        if (!existing.avatarUrl && g.picture) data.avatarUrl = g.picture;
        user = await this.prisma.user.update({ where: { id: existing.id }, data });
      } else {
        try {
          user = await this.prisma.user.create({
            data: {
              googleId: g.sub,
              email,
              isEmailVerified: true,
              fullName: g.name?.trim().slice(0, 80) || email.split('@')[0],
              username: await this.allocateUsername(g.name || email.split('@')[0]),
              avatarUrl: g.picture,
            },
          });
        } catch (e) {
          // Two first-time sign-ins racing: the other one won, so use its row.
          user =
            (await this.prisma.user.findUnique({ where: { googleId: g.sub } })) ??
            (await this.findUserByEmail(email));
          if (!user) throw e;
        }
      }
    }

    this.assertActive(user);
    await this.prisma.user.update({
      where: { id: user.id },
      data: { lastActiveAt: new Date() },
    });

    const pair = await this.tokens.issueTokenPair(this.toPayload(user), client);
    return { ...pair, user: this.publicUser(user) };
  }

  async refresh(presented: string, client?: SessionClient): Promise<TokenPair> {
    return this.tokens.rotate(
      presented,
      async (userId) => {
        const user = await this.prisma.user.findUnique({ where: { id: userId } });
        if (!user) throw new InvalidCredentialsException();
        this.assertActive(user);
        return this.toPayload(user);
      },
      client,
    );
  }

  async logout(presented: string | undefined): Promise<void> {
    if (presented) await this.tokens.revoke(presented);
  }

  async logoutAll(userId: string): Promise<void> {
    await this.tokens.endAllSessions(userId);
  }

  listSessions(userId: string, currentRefreshToken?: string): Promise<SessionInfo[]> {
    return this.tokens.listSessions(userId, currentRefreshToken);
  }

  async revokeSession(userId: string, sessionId: string): Promise<void> {
    const removed = await this.tokens.revokeSession(userId, sessionId);
    if (!removed) throw new SessionNotFoundException();
  }

  // ───────────────────────────── Passwords ─────────────────────────────

  /**
   * Always resolves the same way whether or not the account exists, so this can't be used
   * to discover registered phones/emails. Phone → SMS OTP; email → single-use link
   * (only to verified addresses).
   */
  async forgotPassword(identifierRaw: string): Promise<void> {
    const identifier = classifyIdentifier(identifierRaw);

    if (identifier.kind === 'phone') {
      const user = await this.prisma.user.findUnique({ where: { phone: identifier.value } });
      if (!user || user.status !== 'ACTIVE') return;
      try {
        await this.otp.request(identifier.value, OtpPurpose.RESET_PASSWORD);
      } catch (e) {
        if (!(e instanceof OtpRateLimitedException)) throw e;
      }
      return;
    }

    const user = await this.findUserByEmail(identifier.value);
    if (!user || user.status !== 'ACTIVE' || !user.isEmailVerified || !user.email) return;
    await this.sendEmailToken(user.id, user.email, 'RESET_PASSWORD');
  }

  async resetPassword(input: {
    phone?: string;
    code?: string;
    token?: string;
    newPassword: string;
  }): Promise<void> {
    let userId: string;
    const verified: Prisma.UserUpdateInput = {};

    if (input.token) {
      const payload = await this.emailTokens.consume(input.token, ['RESET_PASSWORD']);
      if (!payload) throw new ResetInvalidException();
      userId = payload.userId;
      verified.isEmailVerified = true; // proved control of the inbox
    } else if (input.phone && input.code) {
      const phone = normalizePhone(input.phone);
      await this.otp.verify(phone, input.code, OtpPurpose.RESET_PASSWORD);
      const user = await this.prisma.user.findUnique({ where: { phone } });
      if (!user) throw new ResetInvalidException();
      userId = user.id;
      verified.isPhoneVerified = true; // proved control of the number
    } else {
      throw new ResetInvalidException();
    }

    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.status !== 'ACTIVE') throw new ResetInvalidException();

    await this.prisma.user.update({
      where: { id: userId },
      data: { ...verified, passwordHash: await bcrypt.hash(input.newPassword, 12) },
    });
    // Anyone holding an old session (possibly the reason for the reset) is signed out.
    await this.tokens.endAllSessions(userId);
    await this.clearLoginFailures(user);
  }

  /** Verifies the current password, sets the new one, ends all sessions and starts a fresh one. */
  async changePassword(
    userId: string,
    currentPassword: string,
    newPassword: string,
    client?: SessionClient,
  ): Promise<TokenPair> {
    const user = await this.requireUser(userId);
    if (!user.passwordHash) throw new PasswordNotSetException();

    const failKey = this.failKey(`uid:${userId}`);
    await this.assertNotLocked(failKey);
    if (!(await bcrypt.compare(currentPassword, user.passwordHash))) {
      await this.registerFailure(failKey);
      throw new PasswordIncorrectException();
    }
    await this.redis.del(failKey);

    await this.prisma.user.update({
      where: { id: userId },
      data: { passwordHash: await bcrypt.hash(newPassword, 12) },
    });
    await this.tokens.endAllSessions(userId);
    return this.tokens.issueTokenPair(this.toPayload(user), client);
  }

  // ───────────────────────────── Email ─────────────────────────────

  async requestEmailVerification(userId: string): Promise<void> {
    const user = await this.requireUser(userId);
    if (!user.email) throw new EmailRequiredException();
    if (user.isEmailVerified) return;
    await this.sendEmailToken(user.id, user.email, 'VERIFY_EMAIL');
  }

  /** Handles both "verify my address" and "confirm my new address" links. */
  async verifyEmail(token: string): Promise<{ email: string }> {
    const payload = await this.emailTokens.consume(token, ['VERIFY_EMAIL', 'CHANGE_EMAIL']);
    if (!payload) throw new EmailTokenInvalidException();

    const user = await this.prisma.user.findUnique({ where: { id: payload.userId } });
    if (!user || user.status !== 'ACTIVE') throw new EmailTokenInvalidException();

    if (payload.kind === 'VERIFY_EMAIL') {
      if (user.email !== payload.email) throw new EmailTokenInvalidException();
      await this.prisma.user.update({
        where: { id: user.id },
        data: { isEmailVerified: true },
      });
      return { email: payload.email };
    }

    const owner = await this.findUserByEmail(payload.email);
    if (owner && owner.id !== user.id) throw new EmailTakenException();
    try {
      await this.prisma.user.update({
        where: { id: user.id },
        data: { email: payload.email, isEmailVerified: true },
      });
    } catch (e) {
      this.rethrowIfUnique(e);
      throw e;
    }
    return { email: payload.email };
  }

  /** Sends a confirmation link to the NEW address; the change only applies once it's clicked. */
  async requestEmailChange(
    userId: string,
    newEmailRaw: string,
    currentPassword?: string,
  ): Promise<void> {
    const user = await this.requireUser(userId);
    if (user.passwordHash) {
      if (!currentPassword || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
        throw new PasswordIncorrectException();
      }
    }
    const email = normalizeEmail(newEmailRaw);
    const owner = await this.findUserByEmail(email);
    if (owner && owner.id !== user.id) throw new EmailTakenException();
    await this.sendEmailToken(user.id, email, 'CHANGE_EMAIL');
  }

  // ───────────────────────────── Phone ─────────────────────────────

  async requestPhoneChange(userId: string, phoneRaw: string): Promise<number> {
    const phone = normalizePhone(phoneRaw);
    await this.assertPhoneAvailable(phone, userId);
    return this.otp.request(phone, OtpPurpose.CHANGE_PHONE);
  }

  async verifyPhoneChange(
    userId: string,
    phoneRaw: string,
    code: string,
  ): Promise<{ phone: string }> {
    const phone = normalizePhone(phoneRaw);
    await this.otp.verify(phone, code, OtpPurpose.CHANGE_PHONE);
    await this.assertPhoneAvailable(phone, userId);
    try {
      await this.prisma.user.update({
        where: { id: userId },
        data: { phone, isPhoneVerified: true },
      });
    } catch (e) {
      this.rethrowIfUnique(e);
      throw e;
    }
    return { phone };
  }

  // ───────────────────────────── Helpers ─────────────────────────────

  private assertActive(user: User): void {
    if (user.status !== 'ACTIVE' || user.deletedAt) throw new AccountSuspendedException();
  }

  private async requireUser(userId: string): Promise<User> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new InvalidCredentialsException();
    this.assertActive(user);
    return user;
  }

  /** Case-insensitive so legacy rows saved with mixed case still match. */
  private findUserByEmail(email: string): Promise<User | null> {
    return this.prisma.user.findFirst({
      where: { email: { equals: email, mode: 'insensitive' } },
    });
  }

  /**
   * A phone number belongs to whoever verified it. If it's held by an account that never
   * verified it, release it so the real owner isn't locked out by a squatter.
   */
  private async assertPhoneAvailable(phone: string, exceptUserId?: string): Promise<void> {
    const existing = await this.prisma.user.findUnique({ where: { phone } });
    if (!existing || existing.id === exceptUserId) return;
    if (existing.isPhoneVerified) throw new PhoneTakenException();
    await this.prisma.user.update({ where: { id: existing.id }, data: { phone: null } });
  }

  private async sendEmailToken(
    userId: string,
    email: string,
    kind: EmailTokenKind,
  ): Promise<void> {
    const token = await this.emailTokens.issue({ kind, userId, email });
    const base = this.config.get('WEB_BASE_URL', { infer: true }).replace(/\/$/, '');
    const copy: Record<EmailTokenKind, { path: string; subject: string; intro: string }> = {
      VERIFY_EMAIL: {
        path: 'verify-email',
        subject: 'Verify your Repose email',
        intro: 'Confirm your email address to finish setting up your Repose account.',
      },
      CHANGE_EMAIL: {
        path: 'verify-email',
        subject: 'Confirm your new Repose email',
        intro: 'Confirm this address to use it for your Repose account.',
      },
      RESET_PASSWORD: {
        path: 'reset-password',
        subject: 'Reset your Repose password',
        intro: 'Use the link below to choose a new password. It expires in 30 minutes.',
      },
    };
    const c = copy[kind];
    await this.mailer.send({
      to: email,
      subject: c.subject,
      text: `${c.intro}\n\n${base}/${c.path}?token=${encodeURIComponent(token)}\n\nIf you didn't request this, you can ignore this email.`,
    });
  }

  private failKey(subject: string): string {
    return `login:fail:${createHash('sha256').update(subject).digest('hex').slice(0, 32)}`;
  }

  private async assertNotLocked(key: string): Promise<void> {
    const count = Number(await this.redis.get(key));
    if (Number.isFinite(count) && count >= MAX_LOGIN_FAILURES) {
      const ttl = await this.redis.ttl(key);
      throw new LoginLockedException(ttl > 0 ? ttl : LOGIN_FAILURE_WINDOW_SECONDS);
    }
  }

  private async registerFailure(key: string): Promise<void> {
    const count = await this.redis.incr(key);
    if (count === 1) await this.redis.expire(key, LOGIN_FAILURE_WINDOW_SECONDS);
  }

  private async clearLoginFailures(user: User): Promise<void> {
    const keys = [this.failKey(`uid:${user.id}`)];
    if (user.email) keys.push(this.failKey(`email:${normalizeEmail(user.email)}`));
    if (user.phone) keys.push(this.failKey(`phone:${user.phone}`));
    await this.redis.del(...keys);
  }

  private getDummyHash(): Promise<string> {
    this.dummyHash ??= bcrypt.hash('repose-dummy-password', 12);
    return this.dummyHash;
  }

  private rethrowIfUnique(e: unknown): void {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
      const target = String((e.meta as { target?: unknown } | undefined)?.target ?? '');
      if (target.includes('phone')) throw new PhoneTakenException();
      if (target.includes('email')) throw new EmailTakenException();
    }
  }

  private publicUser(user: User) {
    return {
      id: user.id,
      fullName: user.fullName,
      phone: user.phone,
      email: user.email,
      username: user.username,
    };
  }

  private async allocateUsername(seed: string): Promise<string> {
    for (let i = 0; i < 10; i++) {
      const candidate = generateUsername(seed);
      const taken = await this.prisma.user.findUnique({
        where: { username: candidate },
      });
      if (!taken) return candidate;
    }
    return generateUsername(seed, true);
  }
}
