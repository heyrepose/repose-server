import { OtpPurpose, Prisma } from '@prisma/client';
import { PasswordIncorrectException } from '../auth/auth.errors';
import { encodeKeyset } from '../../common/pagination/cursor.util';
import { UsersService } from './users.service';

jest.mock('bcrypt', () => ({
  compare: jest.fn(async (pw: string, hash: string) => hash === `hashed:${pw}`),
}));

const D = (n: number) => new Prisma.Decimal(n);

const baseUser = {
  id: '11111111-2222-3333-4444-555555555555',
  email: 'amara@repose.ae',
  phone: '+971501234567',
  passwordHash: 'hashed:Correct-pass1',
  fullName: 'Amara',
  username: 'amara',
  avatarUrl: null,
  bio: null,
  role: 'USER',
  status: 'ACTIVE',
  isPhoneVerified: true,
  isEmailVerified: true,
  ratingAvg: D(4.5),
  ratingCount: 2,
  itemsSoldCount: 1,
  itemsBoughtCount: 1,
  notifyOrderUpdates: true,
  notifyMessages: true,
  notifyMarketing: true,
  fcmTokens: [],
  deletedAt: null,
  createdAt: new Date('2026-01-01T00:00:00Z'),
};

describe('UsersService', () => {
  let prisma: Record<string, Record<string, jest.Mock>> & { $transaction: jest.Mock };
  let tokens: { endAllSessions: jest.Mock };
  let otp: { verify: jest.Mock };
  let listings: { remove: jest.Mock };
  let service: UsersService;

  beforeEach(() => {
    const model = () => ({
      findUnique: jest.fn().mockResolvedValue(null),
      findFirst: jest.fn().mockResolvedValue(null),
      findMany: jest.fn().mockResolvedValue([]),
      update: jest.fn().mockResolvedValue({}),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
      groupBy: jest.fn().mockResolvedValue([]),
    });
    prisma = {
      user: model(),
      order: model(),
      sellerWallet: model(),
      listing: model(),
      cart: model(),
      savedListing: model(),
      notification: model(),
      address: model(),
      otpVerification: model(),
      review: model(),
      $transaction: jest.fn(async (ops: unknown[]) => ops),
    } as never;
    prisma.user.findUnique.mockResolvedValue(baseUser);
    tokens = { endAllSessions: jest.fn().mockResolvedValue(undefined) };
    otp = { verify: jest.fn().mockResolvedValue(undefined) };
    listings = { remove: jest.fn().mockResolvedValue(undefined) };
    service = new UsersService(prisma as never, tokens as never, otp as never, listings as never);
  });

  describe('getMe', () => {
    it('exposes hasPassword but never the hash', async () => {
      const me = await service.getMe(baseUser.id);
      expect(me.hasPassword).toBe(true);
      expect(JSON.stringify(me)).not.toContain('hashed:');
    });

    it('reports hasPassword=false for phone-only accounts', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, passwordHash: null });
      expect((await service.getMe(baseUser.id)).hasPassword).toBe(false);
    });

    it('treats a deleted account as not found', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, deletedAt: new Date() });
      await expect(service.getMe(baseUser.id)).rejects.toMatchObject({ errorCode: 'USER_NOT_FOUND' });
    });
  });

  describe('deleteAccount', () => {
    it('requires the correct password and changes nothing otherwise', async () => {
      await expect(service.deleteAccount(baseUser.id, { password: 'wrong' })).rejects.toBeInstanceOf(
        PasswordIncorrectException,
      );
      await expect(service.deleteAccount(baseUser.id, {})).rejects.toBeInstanceOf(
        PasswordIncorrectException,
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(tokens.endAllSessions).not.toHaveBeenCalled();
    });

    it('passwordless accounts must confirm with a login OTP', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, passwordHash: null });
      await expect(service.deleteAccount(baseUser.id, {})).rejects.toMatchObject({
        errorCode: 'USER_REAUTH_REQUIRED',
      });

      await service.deleteAccount(baseUser.id, { code: '123456' });
      expect(otp.verify).toHaveBeenCalledWith('+971501234567', '123456', OtpPurpose.LOGIN);
      expect(prisma.$transaction).toHaveBeenCalled();
    });

    it('is blocked by open orders', async () => {
      prisma.order.findFirst.mockResolvedValue({ id: 'o1' });
      await expect(
        service.deleteAccount(baseUser.id, { password: 'Correct-pass1' }),
      ).rejects.toMatchObject({
        errorCode: 'USER_DELETE_BLOCKED',
        details: { reasons: ['OPEN_ORDERS'] },
      });
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('is blocked by wallet money, available or pending', async () => {
      prisma.sellerWallet.findUnique.mockResolvedValue({ balanceAed: D(0), pendingAed: D(12.5) });
      await expect(
        service.deleteAccount(baseUser.id, { password: 'Correct-pass1' }),
      ).rejects.toMatchObject({ details: { reasons: ['WALLET_BALANCE'] } });
    });

    it('reports every blocker at once', async () => {
      prisma.order.findFirst.mockResolvedValue({ id: 'o1' });
      prisma.sellerWallet.findUnique.mockResolvedValue({ balanceAed: D(5), pendingAed: D(0) });
      await expect(
        service.deleteAccount(baseUser.id, { password: 'Correct-pass1' }),
      ).rejects.toMatchObject({ details: { reasons: ['OPEN_ORDERS', 'WALLET_BALANCE'] } });
    });

    it('allows deletion with an empty wallet', async () => {
      prisma.sellerWallet.findUnique.mockResolvedValue({ balanceAed: D(0), pendingAed: D(0) });
      await expect(
        service.deleteAccount(baseUser.id, { password: 'Correct-pass1' }),
      ).resolves.toBeUndefined();
    });

    it('removes live listings, scrubs PII, bans the row, and ends every session', async () => {
      prisma.listing.findMany.mockResolvedValue([{ id: 'l1' }, { id: 'l2' }]);
      await service.deleteAccount(baseUser.id, { password: 'Correct-pass1' });

      expect(listings.remove).toHaveBeenCalledWith(baseUser.id, 'l1');
      expect(listings.remove).toHaveBeenCalledWith(baseUser.id, 'l2');

      const data = prisma.user.update.mock.calls[0][0].data;
      expect(data).toMatchObject({
        email: null,
        phone: null,
        passwordHash: null,
        fullName: 'Deleted user',
        avatarUrl: null,
        bio: null,
        fcmTokens: [],
        isPhoneVerified: false,
        isEmailVerified: false,
        status: 'BANNED',
      });
      expect(data.deletedAt).toBeInstanceOf(Date);
      expect(data.username).toMatch(/^deleted_[0-9a-f]{10}$/);

      // personal data tables are cleaned in the same transaction
      expect(prisma.cart.deleteMany).toHaveBeenCalledWith({ where: { userId: baseUser.id } });
      expect(prisma.savedListing.deleteMany).toHaveBeenCalled();
      expect(prisma.notification.deleteMany).toHaveBeenCalled();
      expect(prisma.otpVerification.deleteMany).toHaveBeenCalledWith({
        where: { phone: '+971501234567' },
      });
      expect(prisma.address.updateMany.mock.calls[0][0].data).toMatchObject({
        line1: '[deleted]',
        phone: null,
      });
      expect(tokens.endAllSessions).toHaveBeenCalledWith(baseUser.id);
    });

    it('still deletes when removing one listing fails (it is swept to REMOVED afterwards)', async () => {
      prisma.listing.findMany.mockResolvedValue([{ id: 'l1' }]);
      listings.remove.mockRejectedValue(new Error('boom'));
      await expect(
        service.deleteAccount(baseUser.id, { password: 'Correct-pass1' }),
      ).resolves.toBeUndefined();
      expect(prisma.listing.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: 'REMOVED' } }),
      );
    });

    it('cannot delete an already-deleted account', async () => {
      prisma.user.findUnique.mockResolvedValue({ ...baseUser, deletedAt: new Date() });
      await expect(
        service.deleteAccount(baseUser.id, { password: 'Correct-pass1' }),
      ).rejects.toMatchObject({ errorCode: 'USER_NOT_FOUND' });
    });
  });

  describe('exportData', () => {
    it('returns the user\'s data without secrets, labelling order roles', async () => {
      prisma.order.findMany.mockResolvedValue([
        { id: 'o1', buyerId: baseUser.id, status: 'RELEASED', totalAed: D(100), createdAt: new Date() },
        { id: 'o2', buyerId: 'someone-else', status: 'PAID_HELD', totalAed: D(50), createdAt: new Date() },
      ]);
      prisma.savedListing.findMany.mockResolvedValue([{ listingId: 'l9' }]);

      const out = await service.exportData(baseUser.id);

      expect(out.profile.id).toBe(baseUser.id);
      expect(JSON.stringify(out)).not.toContain('hashed:');
      expect(out.orders.map((o) => o.role)).toEqual(['buyer', 'seller']);
      expect(out.orders[0]).not.toHaveProperty('buyerId');
      expect(out.savedListingIds).toEqual(['l9']);
      expect(out.wallet).toBeNull();
    });

    it('scopes every query to the requesting user', async () => {
      await service.exportData(baseUser.id);
      expect(prisma.address.findMany).toHaveBeenCalledWith({ where: { userId: baseUser.id } });
      expect(prisma.listing.findMany.mock.calls[0][0].where).toEqual({ sellerId: baseUser.id });
      expect(prisma.review.findMany).toHaveBeenCalledWith({ where: { reviewerId: baseUser.id } });
    });
  });

  describe('listReviews (keyset pagination)', () => {
    const review = (i: number) => ({
      id: `r${i}`,
      rating: 5,
      comment: null,
      createdAt: new Date(Date.UTC(2026, 0, 10 - i)),
      reviewer: { id: 'b', username: 'b', avatarUrl: null, fullName: 'B' },
    });

    it('returns a cursor encoding the last row when more pages exist', async () => {
      prisma.review.findMany.mockResolvedValue([review(1), review(2), review(3)]);
      const res = await service.listReviews('seller', { limit: 2 });

      expect(res.data).toHaveLength(2);
      expect(res.meta.nextCursor).toBe(
        encodeKeyset({ publishedAt: review(2).createdAt.toISOString(), id: 'r2' }),
      );
    });

    it('has no cursor on the last page', async () => {
      prisma.review.findMany.mockResolvedValue([review(1)]);
      expect((await service.listReviews('seller', { limit: 2 })).meta.nextCursor).toBeNull();
    });

    it('continues strictly after the cursor row, tie-broken by id', async () => {
      const cursor = encodeKeyset({ publishedAt: '2026-01-08T00:00:00.000Z', id: 'r2' });
      await service.listReviews('seller', { limit: 2, cursor });

      const args = prisma.review.findMany.mock.calls[0][0];
      expect(args.where.OR).toEqual([
        { createdAt: { lt: new Date('2026-01-08T00:00:00.000Z') } },
        { createdAt: new Date('2026-01-08T00:00:00.000Z'), id: { lt: 'r2' } },
      ]);
      expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    });

    it('ignores a malformed cursor instead of failing', async () => {
      await expect(service.listReviews('seller', { cursor: '%%%' })).resolves.toBeDefined();
    });
  });
});
