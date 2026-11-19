import { Injectable, Logger } from '@nestjs/common';
import { ListingStatus, OrderStatus, OtpPurpose, User, UserStatus } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { PrismaService } from '../../prisma/prisma.service';
import { decodeKeyset, encodeKeyset } from '../../common/pagination/cursor.util';
import { PasswordIncorrectException } from '../auth/auth.errors';
import { OtpService } from '../auth/otp/otp.service';
import { TokensService } from '../auth/tokens.service';
import { isValidUsername } from '../auth/username.util';
import { ListingsService } from '../listings/listings.service';
import { DeleteAccountDto, UpdateProfileDto } from './dto/update-profile.dto';
import {
  AccountDeletionBlockedException,
  DeletionBlocker,
  ReauthRequiredException,
  UsernameInvalidException,
  UsernameTakenException,
  UserNotFoundException,
} from './users.errors';

/** Orders that still involve money or a shipment — an account can't be deleted mid-flight. */
const OPEN_ORDER_STATUSES: OrderStatus[] = [
  OrderStatus.PENDING_PAYMENT,
  OrderStatus.PAID_HELD,
  OrderStatus.SHIPPED,
  OrderStatus.DELIVERED,
  OrderStatus.DISPUTED,
];

const LIVE_LISTING_STATUSES: ListingStatus[] = [
  ListingStatus.ACTIVE,
  ListingStatus.DRAFT,
  ListingStatus.FLAGGED,
];

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly tokens: TokensService,
    private readonly otp: OtpService,
    private readonly listings: ListingsService,
  ) {}

  async getMe(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.deletedAt) throw new UserNotFoundException();
    return this.privateProfile(user);
  }

  async updateMe(userId: string, dto: UpdateProfileDto) {
    if (dto.username !== undefined) {
      const normalized = dto.username.toLowerCase();
      if (!isValidUsername(normalized)) throw new UsernameInvalidException();
      const existing = await this.prisma.user.findUnique({
        where: { username: normalized },
      });
      if (existing && existing.id !== userId) throw new UsernameTakenException();
      dto.username = normalized;
    }

    const user = await this.prisma.user.update({
      where: { id: userId },
      data: {
        fullName: dto.fullName,
        username: dto.username,
        bio: dto.bio,
        avatarUrl: dto.avatarUrl,
        notifyOrderUpdates: dto.notifyOrderUpdates,
        notifyMessages: dto.notifyMessages,
        notifyMarketing: dto.notifyMarketing,
      },
    });
    return this.privateProfile(user);
  }

  async getPublicProfile(id: string) {
    const user = await this.prisma.user.findUnique({ where: { id } });
    if (!user || user.status === 'BANNED') throw new UserNotFoundException();
    return this.publicProfile(user);
  }

  async getByUsername(username: string) {
    const user = await this.prisma.user.findUnique({
      where: { username: username.toLowerCase() },
    });
    if (!user || user.status === 'BANNED') throw new UserNotFoundException();
    return this.publicProfile(user);
  }

  async listReviews(
    userId: string,
    opts: { cursor?: string; limit?: number },
  ) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.status === 'BANNED') throw new UserNotFoundException();

    const limit = Math.min(opts.limit ?? 20, 50);
    // Keyset (createdAt, id) paging: stable when reviews are added between pages.
    const cursor = decodeKeyset(opts.cursor);
    const before = cursor ? new Date(cursor.publishedAt) : null;

    const [rows, starGroups] = await Promise.all([
      this.prisma.review.findMany({
        where: {
          revieweeId: userId,
          ...(before
            ? {
                OR: [
                  { createdAt: { lt: before } },
                  { createdAt: before, id: { lt: cursor!.id } },
                ],
              }
            : {}),
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
        include: {
          reviewer: {
            select: {
              id: true,
              username: true,
              avatarUrl: true,
              fullName: true,
            },
          },
        },
      }),
      this.prisma.review.groupBy({
        by: ['rating'],
        where: { revieweeId: userId },
        _count: { rating: true },
      }),
    ]);

    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    const starCounts: Record<string, number> = {
      '1': 0,
      '2': 0,
      '3': 0,
      '4': 0,
      '5': 0,
    };
    for (const g of starGroups) {
      starCounts[String(g.rating)] = g._count.rating;
    }

    return {
      data: page.map((r) => ({
        id: r.id,
        rating: r.rating,
        comment: r.comment,
        createdAt: r.createdAt.toISOString(),
        reviewer: {
          id: r.reviewer.id,
          username: r.reviewer.username,
          avatarUrl: r.reviewer.avatarUrl,
          fullName: r.reviewer.fullName,
        },
      })),
      meta: {
        nextCursor:
          rows.length > limit && last
            ? encodeKeyset({ publishedAt: last.createdAt.toISOString(), id: last.id })
            : null,
        averageRating: user.ratingAvg.toString(),
        reviewCount: user.ratingCount,
        starCounts,
      },
    };
  }

  async addFcmToken(userId: string, token: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UserNotFoundException();
    if (user.fcmTokens.includes(token)) return;
    await this.prisma.user.update({
      where: { id: userId },
      data: { fcmTokens: { set: [...user.fcmTokens, token] } },
    });
  }

  async removeFcmToken(userId: string, token: string): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user) throw new UserNotFoundException();
    await this.prisma.user.update({
      where: { id: userId },
      data: { fcmTokens: { set: user.fcmTokens.filter((t) => t !== token) } },
    });
  }

  // ───────────────────────────── Account lifecycle ─────────────────────────────

  /**
   * Machine-readable copy of everything we hold about the user (data-portability request).
   * Chat message bodies are not included.
   */
  async exportData(userId: string) {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.deletedAt) throw new UserNotFoundException();

    const [addresses, listings, orders, reviewsGiven, reviewsReceived, saved, wallet] =
      await Promise.all([
        this.prisma.address.findMany({ where: { userId } }),
        this.prisma.listing.findMany({
          where: { sellerId: userId },
          select: {
            id: true,
            title: true,
            description: true,
            brand: true,
            size: true,
            condition: true,
            priceAed: true,
            status: true,
            createdAt: true,
            publishedAt: true,
          },
        }),
        this.prisma.order.findMany({
          where: { OR: [{ buyerId: userId }, { items: { some: { sellerId: userId } } }] },
          orderBy: { createdAt: 'desc' },
          take: 1000,
          select: {
            id: true,
            buyerId: true,
            status: true,
            subtotalAed: true,
            commissionAed: true,
            totalAed: true,
            createdAt: true,
          },
        }),
        this.prisma.review.findMany({ where: { reviewerId: userId } }),
        this.prisma.review.findMany({ where: { revieweeId: userId } }),
        this.prisma.savedListing.findMany({ where: { userId }, select: { listingId: true } }),
        this.prisma.sellerWallet.findUnique({
          where: { userId },
          include: { ledger: { orderBy: { createdAt: 'desc' }, take: 1000 } },
        }),
      ]);

    return {
      exportedAt: new Date().toISOString(),
      profile: this.privateProfile(user),
      addresses,
      listings,
      orders: orders.map(({ buyerId, ...o }) => ({
        ...o,
        role: buyerId === userId ? 'buyer' : 'seller',
      })),
      reviewsGiven,
      reviewsReceived,
      savedListingIds: saved.map((s) => s.listingId),
      wallet: wallet
        ? {
            balanceAed: wallet.balanceAed,
            pendingAed: wallet.pendingAed,
            ledger: wallet.ledger,
          }
        : null,
    };
  }

  /**
   * Deletes the account by anonymising it: personal data is scrubbed and the user can no
   * longer sign in, but the row is kept so orders, reviews and the wallet ledger stay
   * consistent for the other parties. Blocked while money or shipments are in flight.
   */
  async deleteAccount(userId: string, dto: DeleteAccountDto): Promise<void> {
    const user = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!user || user.deletedAt) throw new UserNotFoundException();

    await this.reauthenticate(user, dto);

    const blockers: DeletionBlocker[] = [];
    const openOrder = await this.prisma.order.findFirst({
      where: {
        status: { in: OPEN_ORDER_STATUSES },
        OR: [{ buyerId: userId }, { items: { some: { sellerId: userId } } }],
      },
      select: { id: true },
    });
    if (openOrder) blockers.push('OPEN_ORDERS');

    const wallet = await this.prisma.sellerWallet.findUnique({ where: { userId } });
    if (wallet && (wallet.balanceAed.gt(0) || wallet.pendingAed.gt(0))) {
      blockers.push('WALLET_BALANCE');
    }
    if (blockers.length) throw new AccountDeletionBlockedException(blockers);

    // Pull live listings (also de-indexes them from search via the listing events).
    const live = await this.prisma.listing.findMany({
      where: { sellerId: userId, status: { in: LIVE_LISTING_STATUSES } },
      select: { id: true },
    });
    for (const { id } of live) {
      try {
        await this.listings.remove(userId, id);
      } catch (e) {
        this.logger.warn(`Could not remove listing ${id} during account deletion: ${(e as Error).message}`);
      }
    }
    await this.prisma.listing.updateMany({
      where: { sellerId: userId, status: { in: LIVE_LISTING_STATUSES } },
      data: { status: ListingStatus.REMOVED },
    });

    await this.prisma.$transaction([
      this.prisma.cart.deleteMany({ where: { userId } }),
      this.prisma.savedListing.deleteMany({ where: { userId } }),
      this.prisma.notification.deleteMany({ where: { userId } }),
      // Addresses are referenced by past orders (which keep their own snapshot), so scrub in place.
      this.prisma.address.updateMany({
        where: { userId },
        data: {
          label: null,
          line1: '[deleted]',
          line2: null,
          city: '[deleted]',
          emirate: '[deleted]',
          postalCode: null,
          phone: null,
          isDefault: false,
        },
      }),
      ...(user.phone
        ? [this.prisma.otpVerification.deleteMany({ where: { phone: user.phone } })]
        : []),
      this.prisma.user.update({
        where: { id: userId },
        data: {
          email: null,
          phone: null,
          passwordHash: null,
          fullName: 'Deleted user',
          username: `deleted_${userId.replace(/-/g, '').slice(0, 10)}`,
          avatarUrl: null,
          bio: null,
          fcmTokens: [],
          isPhoneVerified: false,
          isEmailVerified: false,
          notifyOrderUpdates: false,
          notifyMessages: false,
          notifyMarketing: false,
          status: UserStatus.BANNED,
          deletedAt: new Date(),
        },
      }),
    ]);

    await this.tokens.endAllSessions(userId);
  }

  private async reauthenticate(user: User, dto: DeleteAccountDto): Promise<void> {
    if (user.passwordHash) {
      if (!dto.password || !(await bcrypt.compare(dto.password, user.passwordHash))) {
        throw new PasswordIncorrectException();
      }
      return;
    }
    if (user.phone && dto.code) {
      await this.otp.verify(user.phone, dto.code, OtpPurpose.LOGIN);
      return;
    }
    throw new ReauthRequiredException();
  }

  private privateProfile(user: User) {
    return {
      id: user.id,
      email: user.email,
      phone: user.phone,
      fullName: user.fullName,
      username: user.username,
      avatarUrl: user.avatarUrl,
      bio: user.bio,
      role: user.role,
      status: user.status,
      isPhoneVerified: user.isPhoneVerified,
      isEmailVerified: user.isEmailVerified,
      hasPassword: Boolean(user.passwordHash),
      hasGoogle: Boolean(user.googleId),
      ratingAvg: user.ratingAvg.toString(),
      ratingCount: user.ratingCount,
      reviewCount: user.ratingCount,
      itemsSoldCount: user.itemsSoldCount,
      itemsBoughtCount: user.itemsBoughtCount,
      notifyOrderUpdates: user.notifyOrderUpdates,
      notifyMessages: user.notifyMessages,
      notifyMarketing: user.notifyMarketing,
      createdAt: user.createdAt.toISOString(),
    };
  }

  private publicProfile(user: User) {
    return {
      id: user.id,
      fullName: user.fullName,
      username: user.username,
      avatarUrl: user.avatarUrl,
      bio: user.bio,
      ratingAvg: user.ratingAvg.toString(),
      ratingCount: user.ratingCount,
      reviewCount: user.ratingCount,
      itemsSoldCount: user.itemsSoldCount,
      createdAt: user.createdAt.toISOString(),
    };
  }
}
