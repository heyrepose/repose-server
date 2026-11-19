import { OtpPurpose, Prisma } from '@prisma/client';
import {
  AuthService,
  MAX_LOGIN_FAILURES,
} from './auth.service';
import {
  AccountSuspendedException,
  EmailTakenException,
  EmailTokenInvalidException,
  InvalidCredentialsException,
  LoginLockedException,
  OtpRateLimitedException,
  PasswordIncorrectException,
  PasswordNotSetException,
  PhoneNotVerifiedException,
  PhoneTakenException,
  ResetInvalidException,
} from './auth.errors';

// bcrypt is slow by design; a deterministic fake keeps the suite fast and lets us assert on hashes.
jest.mock('bcrypt', () => ({
  hash: jest.fn(async (pw: string) => `hashed:${pw}`),
  compare: jest.fn(async (pw: string, hash: string) => hash === `hashed:${pw}`),
}));
// eslint-disable-next-line @typescript-eslint/no-var-requires
const bcrypt = require('bcrypt') as { compare: jest.Mock; hash: jest.Mock };

class FakeRedis {
  kv = new Map<string, string>();
  async get(k: string) {
    return this.kv.get(k) ?? null;
  }
  async set(k: string, v: string) {
    this.kv.set(k, v);
  }
  async del(...ks: string[]) {
    ks.forEach((k) => this.kv.delete(k));
  }
  async incr(k: string) {
    const n = Number(this.kv.get(k) ?? 0) + 1;
    this.kv.set(k, String(n));
    return n;
  }
  async expire() {}
  async ttl() {
    return 600;
  }
}

const baseUser = {
  id: 'u1',
  email: 'amara@repose.ae',
  phone: '+971501234567',
  passwordHash: 'hashed:Correct-pass1',
  fullName: 'Amara',
  username: 'amara',
  role: 'USER',
  status: 'ACTIVE',
  isPhoneVerified: true,
  isEmailVerified: true,
  deletedAt: null,
  googleId: null as string | null,
  avatarUrl: null as string | null,
};

describe('AuthService', () => {
  let prisma: {
    user: {
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
    };
  };
  let otp: { request: jest.Mock; verify: jest.Mock };
  let tokens: Record<string, jest.Mock>;
  let redis: FakeRedis;
  let emailTokens: { issue: jest.Mock; consume: jest.Mock };
  let mailer: { send: jest.Mock };
  let google: { verify: jest.Mock };
  let service: AuthService;

  beforeEach(() => {
    jest.clearAllMocks();
    prisma = {
      user: {
        findUnique: jest.fn().mockResolvedValue(null),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(async ({ data }) => ({ ...baseUser, ...data, id: 'new-user' })),
        update: jest.fn(async ({ data, where }) => ({ ...baseUser, ...data, id: where.id })),
      },
    };
    otp = { request: jest.fn().mockResolvedValue(300), verify: jest.fn().mockResolvedValue(undefined) };
    tokens = {
      issueTokenPair: jest.fn().mockResolvedValue({ accessToken: 'at', refreshToken: 'rt' }),
      rotate: jest.fn(),
      revoke: jest.fn(),
      endAllSessions: jest.fn().mockResolvedValue(undefined),
      listSessions: jest.fn().mockResolvedValue([]),
      revokeSession: jest.fn().mockResolvedValue(true),
    };
    redis = new FakeRedis();
    emailTokens = { issue: jest.fn().mockResolvedValue('tok123'), consume: jest.fn() };
    mailer = { send: jest.fn().mockResolvedValue(undefined) };
    google = {
      verify: jest.fn().mockResolvedValue({
        sub: 'g-123',
        email: 'Amara@Repose.AE',
        name: 'Amara Studio',
        picture: 'https://lh3.googleusercontent.com/a/pic',
      }),
    };
    service = new AuthService(
      prisma as never,
      otp as never,
      tokens as never,
      redis as never,
      emailTokens as never,
      mailer as never,
      { get: () => 'http://localhost:4001' } as never,
      google as never,
    );
  });

  describe('loginWithGoogle', () => {
    it('signs in a user already linked to that Google account', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, googleId: 'g-123' });
      const res = await service.loginWithGoogle('id-token', { ip: '1.1.1.1' });

      expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { googleId: 'g-123' } });
      expect(res.accessToken).toBe('at');
      expect(prisma.user.create).not.toHaveBeenCalled();
      expect(tokens.issueTokenPair).toHaveBeenCalledWith(
        expect.objectContaining({ sub: 'u1' }),
        { ip: '1.1.1.1' },
      );
    });

    it('creates a passwordless, email-verified account for a first-time Google user', async () => {
      await service.loginWithGoogle('id-token');

      expect(prisma.user.create).toHaveBeenCalledTimes(1);
      expect(prisma.user.create.mock.calls[0][0].data).toMatchObject({
        googleId: 'g-123',
        email: 'amara@repose.ae', // normalized
        isEmailVerified: true,
        fullName: 'Amara Studio',
        avatarUrl: 'https://lh3.googleusercontent.com/a/pic',
      });
      expect(prisma.user.create.mock.calls[0][0].data).not.toHaveProperty('passwordHash');
    });

    it('links an existing account with the same verified email, keeping its password', async () => {
      prisma.user.findFirst.mockResolvedValue({ ...baseUser, isEmailVerified: true });
      await service.loginWithGoogle('id-token');

      const data = prisma.user.update.mock.calls[0][0].data;
      expect(data).toMatchObject({ googleId: 'g-123', isEmailVerified: true });
      expect(data).not.toHaveProperty('passwordHash');
      expect(tokens.endAllSessions).not.toHaveBeenCalled();
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('wipes the password and ends sessions when linking an account whose email was never verified (pre-registration takeover)', async () => {
      prisma.user.findFirst.mockResolvedValue({ ...baseUser, isEmailVerified: false });
      await service.loginWithGoogle('id-token');

      expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({
        googleId: 'g-123',
        isEmailVerified: true,
        passwordHash: null,
      });
      expect(tokens.endAllSessions).toHaveBeenCalledWith('u1');
    });

    it('does not overwrite an avatar the user already has', async () => {
      prisma.user.findFirst.mockResolvedValue({ ...baseUser, avatarUrl: 'https://mine/a.png' });
      await service.loginWithGoogle('id-token');
      expect(prisma.user.update.mock.calls[0][0].data).not.toHaveProperty('avatarUrl');
    });

    it('refuses an email already linked to a different Google account', async () => {
      prisma.user.findFirst.mockResolvedValue({ ...baseUser, googleId: 'someone-else' });
      await expect(service.loginWithGoogle('id-token')).rejects.toMatchObject({
        errorCode: 'AUTH_GOOGLE_CONFLICT',
      });
      expect(tokens.issueTokenPair).not.toHaveBeenCalled();
    });

    it.each([
      ['suspended', { status: 'SUSPENDED' }],
      ['deleted', { deletedAt: new Date() }],
    ])('refuses %s accounts, whether found by Google id or by email', async (_n, over) => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, googleId: 'g-123', ...over });
      await expect(service.loginWithGoogle('id-token')).rejects.toBeInstanceOf(
        AccountSuspendedException,
      );

      prisma.user.findUnique.mockResolvedValue(null);
      prisma.user.findFirst.mockResolvedValue({ ...baseUser, ...over });
      await expect(service.loginWithGoogle('id-token')).rejects.toBeInstanceOf(
        AccountSuspendedException,
      );
      expect(tokens.issueTokenPair).not.toHaveBeenCalled();
    });

    it('recovers when a concurrent first sign-in created the account', async () => {
      let raced = false;
      prisma.user.create.mockImplementation(async () => {
        raced = true; // the competing request inserts its row first
        throw new Error('unique violation');
      });
      prisma.user.findUnique.mockImplementation(async ({ where }: { where: { googleId?: string } }) =>
        where.googleId && raced ? { ...baseUser, googleId: 'g-123' } : null,
      );
      await expect(service.loginWithGoogle('id-token')).resolves.toBeDefined();
      expect(tokens.issueTokenPair).toHaveBeenCalled();
    });

    it('propagates verification failures without touching the database', async () => {
      google.verify.mockRejectedValue(new Error('bad token'));
      await expect(service.loginWithGoogle('bad')).rejects.toThrow('bad token');
      expect(prisma.user.findUnique).not.toHaveBeenCalled();
      expect(prisma.user.create).not.toHaveBeenCalled();
    });
  });

  describe('signup', () => {
    it('normalizes email and phone before storing', async () => {
      await service.signup({
        fullName: 'Amara',
        email: ' Amara@Repose.AE ',
        phone: '+971 50 123 4567',
      });
      expect(prisma.user.create.mock.calls[0][0].data).toMatchObject({
        email: 'amara@repose.ae',
        phone: '+971501234567',
      });
    });

    it('rejects an email that exists in a different case', async () => {
      prisma.user.findFirst.mockResolvedValue({ ...baseUser, email: 'Amara@Repose.ae' });
      await expect(service.signup({ fullName: 'X', email: 'AMARA@repose.ae' })).rejects.toBeInstanceOf(
        EmailTakenException,
      );
      expect(prisma.user.findFirst.mock.calls[0][0].where.email).toMatchObject({
        equals: 'amara@repose.ae',
        mode: 'insensitive',
      });
    });

    it('rejects a phone already verified by another account', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, isPhoneVerified: true });
      await expect(service.signup({ fullName: 'X', phone: '+971501234567' })).rejects.toBeInstanceOf(
        PhoneTakenException,
      );
      expect(prisma.user.create).not.toHaveBeenCalled();
    });

    it('releases a phone held by an account that never verified it (anti-squatting)', async () => {
      prisma.user.findUnique.mockResolvedValueOnce({
        ...baseUser,
        id: 'squatter',
        isPhoneVerified: false,
      });
      await service.signup({ fullName: 'Real Owner', phone: '+971501234567' });
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'squatter' },
        data: { phone: null },
      });
      expect(prisma.user.create).toHaveBeenCalled();
    });

    it('sends an OTP for phone signups and a verification email for email signups', async () => {
      await service.signup({ fullName: 'A', phone: '+971501234567', email: 'a@b.co' });
      expect(otp.request).toHaveBeenCalledWith('+971501234567', OtpPurpose.SIGNUP);
      expect(emailTokens.issue).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'VERIFY_EMAIL', email: 'a@b.co' }),
      );
      expect(mailer.send).toHaveBeenCalledWith(
        expect.objectContaining({
          to: 'a@b.co',
          text: expect.stringContaining('http://localhost:4001/verify-email?token=tok123'),
        }),
      );
    });

    it('maps a unique-constraint race on phone to PhoneTaken', async () => {
      prisma.user.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 'x',
          meta: { target: ['phone'] },
        }),
      );
      await expect(service.signup({ fullName: 'X', phone: '+971509999999' })).rejects.toBeInstanceOf(
        PhoneTakenException,
      );
    });
  });

  describe('login', () => {
    it('signs in with the right password and returns tokens', async () => {
      prisma.user.findUnique.mockResolvedValue(baseUser);
      const res = await service.login('+971 50 123 4567', 'Correct-pass1', { ip: '1.1.1.1' });
      expect(res.accessToken).toBe('at');
      expect(tokens.issueTokenPair).toHaveBeenCalledWith(
        expect.objectContaining({ sub: 'u1' }),
        { ip: '1.1.1.1' },
      );
      // phone identifier was normalized before lookup
      expect(prisma.user.findUnique).toHaveBeenCalledWith({ where: { phone: '+971501234567' } });
    });

    it('finds email accounts case-insensitively', async () => {
      prisma.user.findFirst.mockResolvedValue(baseUser);
      await service.login(' AMARA@Repose.ae ', 'Correct-pass1');
      expect(prisma.user.findFirst.mock.calls[0][0].where.email).toMatchObject({
        equals: 'amara@repose.ae',
        mode: 'insensitive',
      });
    });

    it('gives the same error for unknown accounts and still spends a bcrypt compare', async () => {
      await expect(service.login('nobody@x.co', 'whatever1')).rejects.toBeInstanceOf(
        InvalidCredentialsException,
      );
      expect(bcrypt.compare).toHaveBeenCalledTimes(1);
    });

    it('rejects a wrong password', async () => {
      prisma.user.findUnique.mockResolvedValue(baseUser);
      await expect(service.login('+971501234567', 'nope')).rejects.toBeInstanceOf(
        InvalidCredentialsException,
      );
    });

    it(`locks the account after ${MAX_LOGIN_FAILURES} failures, even for the right password`, async () => {
      prisma.user.findUnique.mockResolvedValue(baseUser);
      for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
        await expect(service.login('+971501234567', 'wrong')).rejects.toBeInstanceOf(
          InvalidCredentialsException,
        );
      }
      await expect(service.login('+971501234567', 'Correct-pass1')).rejects.toBeInstanceOf(
        LoginLockedException,
      );
    });

    it('a successful login resets the failure counter', async () => {
      prisma.user.findUnique.mockResolvedValue(baseUser);
      for (let i = 0; i < MAX_LOGIN_FAILURES - 1; i++) {
        await expect(service.login('+971501234567', 'wrong')).rejects.toBeInstanceOf(
          InvalidCredentialsException,
        );
      }
      await service.login('+971501234567', 'Correct-pass1');
      await expect(service.login('+971501234567', 'wrong')).rejects.toBeInstanceOf(
        InvalidCredentialsException,
      );
    });

    it('blocks sign-in when the phone was never verified, after the password checks out', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, isPhoneVerified: false });
      const err = await service.login('+971501234567', 'Correct-pass1').catch((e) => e);
      expect(err).toBeInstanceOf(PhoneNotVerifiedException);
      expect(err.getResponse().details.phone).toBe('+971•••••4567'); // never echoes the full number
      expect(tokens.issueTokenPair).not.toHaveBeenCalled();
    });

    it('does not reveal phone-verification status for a wrong password', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, isPhoneVerified: false });
      await expect(service.login('+971501234567', 'wrong')).rejects.toBeInstanceOf(
        InvalidCredentialsException,
      );
    });

    it('lets email-only accounts in without a phone to verify', async () => {
      prisma.user.findFirst.mockResolvedValue({ ...baseUser, phone: null, isPhoneVerified: false });
      await expect(service.login('amara@repose.ae', 'Correct-pass1')).resolves.toBeDefined();
    });

    it.each([
      ['suspended', { status: 'SUSPENDED' }],
      ['banned', { status: 'BANNED' }],
      ['deleted', { deletedAt: new Date() }],
    ])('refuses %s accounts', async (_n, over) => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, ...over });
      await expect(service.login('+971501234567', 'Correct-pass1')).rejects.toBeInstanceOf(
        AccountSuspendedException,
      );
    });

    it('passwordless accounts cannot password-login', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, passwordHash: null });
      await expect(service.login('+971501234567', 'anything1')).rejects.toBeInstanceOf(
        InvalidCredentialsException,
      );
    });
  });

  describe('forgotPassword', () => {
    it('does nothing (silently) for unknown phones', async () => {
      await expect(service.forgotPassword('+971500000000')).resolves.toBeUndefined();
      expect(otp.request).not.toHaveBeenCalled();
    });

    it('sends a RESET_PASSWORD OTP for known phones', async () => {
      prisma.user.findUnique.mockResolvedValue(baseUser);
      await service.forgotPassword('+971 50 123 4567');
      expect(otp.request).toHaveBeenCalledWith('+971501234567', OtpPurpose.RESET_PASSWORD);
    });

    it('swallows OTP rate limiting so the response is identical', async () => {
      prisma.user.findUnique.mockResolvedValue(baseUser);
      otp.request.mockRejectedValue(new OtpRateLimitedException());
      await expect(service.forgotPassword('+971501234567')).resolves.toBeUndefined();
    });

    it('only emails verified addresses', async () => {
      prisma.user.findFirst.mockResolvedValue({ ...baseUser, isEmailVerified: false });
      await service.forgotPassword('amara@repose.ae');
      expect(mailer.send).not.toHaveBeenCalled();

      prisma.user.findFirst.mockResolvedValue(baseUser);
      await service.forgotPassword('amara@repose.ae');
      expect(mailer.send).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('/reset-password?token=tok123'),
        }),
      );
    });

    it('does not email suspended accounts', async () => {
      prisma.user.findFirst.mockResolvedValue({ ...baseUser, status: 'SUSPENDED' });
      await service.forgotPassword('amara@repose.ae');
      expect(mailer.send).not.toHaveBeenCalled();
    });
  });

  describe('resetPassword', () => {
    it('resets via an emailed token, ends all sessions, and marks the email verified', async () => {
      emailTokens.consume.mockResolvedValue({ kind: 'RESET_PASSWORD', userId: 'u1', email: 'a@b.co' });
      prisma.user.findUnique.mockResolvedValue(baseUser);
      await service.resetPassword({ token: 'tok', newPassword: 'Brand-new9' });

      expect(emailTokens.consume).toHaveBeenCalledWith('tok', ['RESET_PASSWORD']);
      expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({
        passwordHash: 'hashed:Brand-new9',
        isEmailVerified: true,
      });
      expect(tokens.endAllSessions).toHaveBeenCalledWith('u1');
    });

    it('resets via phone OTP and marks the phone verified', async () => {
      prisma.user.findUnique.mockResolvedValue(baseUser);
      await service.resetPassword({
        phone: '+971 50 123 4567',
        code: '123456',
        newPassword: 'Brand-new9',
      });
      expect(otp.verify).toHaveBeenCalledWith('+971501234567', '123456', OtpPurpose.RESET_PASSWORD);
      expect(prisma.user.update.mock.calls[0][0].data).toMatchObject({ isPhoneVerified: true });
      expect(tokens.endAllSessions).toHaveBeenCalledWith('u1');
    });

    it('clears the lockout so the user can sign in with the new password', async () => {
      prisma.user.findUnique.mockResolvedValue(baseUser);
      prisma.user.findFirst.mockResolvedValue(baseUser);
      for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
        await service.login('+971501234567', 'wrong').catch(() => undefined);
      }
      await expect(service.login('+971501234567', 'Correct-pass1')).rejects.toBeInstanceOf(
        LoginLockedException,
      );
      await service.resetPassword({
        phone: '+971501234567',
        code: '123456',
        newPassword: 'Brand-new9',
      });
      await expect(service.login('+971501234567', 'Correct-pass1')).resolves.toBeDefined();
    });

    it('rejects an invalid or already-used token', async () => {
      emailTokens.consume.mockResolvedValue(null);
      await expect(service.resetPassword({ token: 'x', newPassword: 'Brand-new9' })).rejects.toBeInstanceOf(
        ResetInvalidException,
      );
      expect(prisma.user.update).not.toHaveBeenCalled();
    });

    it('rejects when neither a token nor phone+code is supplied', async () => {
      await expect(service.resetPassword({ newPassword: 'Brand-new9' })).rejects.toBeInstanceOf(
        ResetInvalidException,
      );
    });

    it('rejects resets for suspended accounts', async () => {
      emailTokens.consume.mockResolvedValue({ kind: 'RESET_PASSWORD', userId: 'u1', email: 'a@b.co' });
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, status: 'BANNED' });
      await expect(service.resetPassword({ token: 't', newPassword: 'Brand-new9' })).rejects.toBeInstanceOf(
        ResetInvalidException,
      );
    });
  });

  describe('changePassword', () => {
    beforeEach(() => prisma.user.findUnique.mockResolvedValue(baseUser));

    it('rejects a wrong current password without changing anything', async () => {
      await expect(service.changePassword('u1', 'wrong', 'Brand-new9')).rejects.toBeInstanceOf(
        PasswordIncorrectException,
      );
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(tokens.endAllSessions).not.toHaveBeenCalled();
    });

    it('rejects accounts that have no password yet', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, passwordHash: null });
      await expect(service.changePassword('u1', 'x', 'Brand-new9')).rejects.toBeInstanceOf(
        PasswordNotSetException,
      );
    });

    it('ends every session, then starts a fresh one for the caller', async () => {
      const order: string[] = [];
      tokens.endAllSessions.mockImplementation(async () => void order.push('end'));
      tokens.issueTokenPair.mockImplementation(async () => {
        order.push('issue');
        return { accessToken: 'new-at', refreshToken: 'new-rt' };
      });

      const pair = await service.changePassword('u1', 'Correct-pass1', 'Brand-new9', { ip: '1.1.1.1' });

      expect(prisma.user.update.mock.calls[0][0].data.passwordHash).toBe('hashed:Brand-new9');
      expect(order).toEqual(['end', 'issue']);
      expect(pair).toEqual({ accessToken: 'new-at', refreshToken: 'new-rt' });
    });

    it('locks out repeated wrong current-password guesses', async () => {
      for (let i = 0; i < MAX_LOGIN_FAILURES; i++) {
        await service.changePassword('u1', 'wrong', 'Brand-new9').catch(() => undefined);
      }
      await expect(
        service.changePassword('u1', 'Correct-pass1', 'Brand-new9'),
      ).rejects.toBeInstanceOf(LoginLockedException);
    });
  });

  describe('email verification & change', () => {
    it('verifies the address the token was issued for', async () => {
      emailTokens.consume.mockResolvedValue({ kind: 'VERIFY_EMAIL', userId: 'u1', email: 'amara@repose.ae' });
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, isEmailVerified: false });
      await expect(service.verifyEmail('t')).resolves.toEqual({ email: 'amara@repose.ae' });
      expect(prisma.user.update.mock.calls[0][0].data).toEqual({ isEmailVerified: true });
    });

    it('rejects a verify token if the account email has since changed', async () => {
      emailTokens.consume.mockResolvedValue({ kind: 'VERIFY_EMAIL', userId: 'u1', email: 'old@repose.ae' });
      prisma.user.findUnique.mockResolvedValue(baseUser);
      await expect(service.verifyEmail('t')).rejects.toBeInstanceOf(EmailTokenInvalidException);
    });

    it('rejects unknown tokens', async () => {
      emailTokens.consume.mockResolvedValue(null);
      await expect(service.verifyEmail('t')).rejects.toBeInstanceOf(EmailTokenInvalidException);
    });

    it('applies a confirmed email change and marks it verified', async () => {
      emailTokens.consume.mockResolvedValue({ kind: 'CHANGE_EMAIL', userId: 'u1', email: 'new@repose.ae' });
      prisma.user.findUnique.mockResolvedValue(baseUser);
      await service.verifyEmail('t');
      expect(prisma.user.update.mock.calls[0][0].data).toEqual({
        email: 'new@repose.ae',
        isEmailVerified: true,
      });
    });

    it('refuses a change to an address someone else took in the meantime', async () => {
      emailTokens.consume.mockResolvedValue({ kind: 'CHANGE_EMAIL', userId: 'u1', email: 'new@repose.ae' });
      prisma.user.findUnique.mockResolvedValue(baseUser);
      prisma.user.findFirst.mockResolvedValue({ ...baseUser, id: 'other' });
      await expect(service.verifyEmail('t')).rejects.toBeInstanceOf(EmailTakenException);
    });

    it('requires the current password to start an email change, then mails the NEW address', async () => {
      prisma.user.findUnique.mockResolvedValue(baseUser);
      await expect(service.requestEmailChange('u1', 'new@repose.ae', 'wrong')).rejects.toBeInstanceOf(
        PasswordIncorrectException,
      );
      expect(mailer.send).not.toHaveBeenCalled();

      await service.requestEmailChange('u1', 'New@Repose.ae', 'Correct-pass1');
      expect(emailTokens.issue).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'CHANGE_EMAIL', email: 'new@repose.ae' }),
      );
      expect(mailer.send).toHaveBeenCalledWith(expect.objectContaining({ to: 'new@repose.ae' }));
      // the account email itself is untouched until the link is clicked
      expect(prisma.user.update).not.toHaveBeenCalled();
    });
  });

  describe('phone change', () => {
    it("refuses a number that's verified on another account", async () => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, id: 'other' });
      await expect(service.requestPhoneChange('u1', '+971509999999')).rejects.toBeInstanceOf(
        PhoneTakenException,
      );
      expect(otp.request).not.toHaveBeenCalled();
    });

    it('sends a CHANGE_PHONE OTP, and updates + verifies the phone on success', async () => {
      await service.requestPhoneChange('u1', '+971 50 999 9999');
      expect(otp.request).toHaveBeenCalledWith('+971509999999', OtpPurpose.CHANGE_PHONE);

      await expect(service.verifyPhoneChange('u1', '+971509999999', '123456')).resolves.toEqual({
        phone: '+971509999999',
      });
      expect(otp.verify).toHaveBeenCalledWith('+971509999999', '123456', OtpPurpose.CHANGE_PHONE);
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'u1' },
        data: { phone: '+971509999999', isPhoneVerified: true },
      });
    });
  });

  describe('sessions', () => {
    it('logout without a token is a no-op; with one it revokes it', async () => {
      await service.logout(undefined);
      expect(tokens.revoke).not.toHaveBeenCalled();
      await service.logout('tok');
      expect(tokens.revoke).toHaveBeenCalledWith('tok');
    });

    it('logoutAll ends every session', async () => {
      await service.logoutAll('u1');
      expect(tokens.endAllSessions).toHaveBeenCalledWith('u1');
    });

    it('revoking an unknown session 404s', async () => {
      tokens.revokeSession.mockResolvedValue(false);
      await expect(service.revokeSession('u1', 'sid')).rejects.toMatchObject({
        errorCode: 'AUTH_SESSION_NOT_FOUND',
      });
    });
  });
});
