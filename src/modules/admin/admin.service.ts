import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ListingStatus,
  OrderStatus,
  Prisma,
  UserStatus,
} from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { PrismaService } from '../../prisma/prisma.service';
import { TokensService } from '../auth/tokens.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ListingEvents } from '../search/search.constants';
import { AdminActivityService } from './admin-activity.service';
import { dayRange, uaeDate } from './admin-finance.util';
import {
  can,
  maskEmail,
  maskPhone,
  StaffPrincipal,
} from './admin.permissions';
import {
  AdminCategoryNotFoundException,
  AdminListingNotFoundException,
  AdminListingNotModeratableException,
  AdminUserNotFoundException,
} from './admin.errors';
import {
  AdminListingsQueryDto,
  AdminModerationStatus,
  AdminReportsQueryDto,
  AdminUsersQueryDto,
  ModerateListingDto,
  UpdateCategoryAdminDto,
  UpdateUserStatusDto,
} from './dto/admin.dto';
import { REPORTS_FOR_REVIEW } from '../listings/listing-reports.constants';

interface ReportCursor {
  count: number;
  id: string;
}

function encodeReportCursor(cursor: ReportCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url');
}

function decodeReportCursor(raw?: string): ReportCursor | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, 'base64url').toString('utf8'),
    ) as ReportCursor;
    if (
      typeof parsed?.count === 'number' &&
      typeof parsed?.id === 'string'
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

function asAttrs(
  value: Prisma.JsonValue | null | undefined,
): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return { ...(value as Record<string, unknown>) };
  }
  return {};
}

/** `{ ALL: 12, ACTIVE: 9, … }` for the count tiles above a list. */
function statusCounts(
  groups: Array<{ status: string; _count: { _all: number } }>,
): Record<string, number> {
  const counts: Record<string, number> = { ALL: 0 };
  for (const group of groups) {
    counts[group.status] = group._count._all;
    counts.ALL += group._count._all;
  }
  return counts;
}

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
    private readonly tokens: TokensService,
    private readonly notifications: NotificationsService,
    private readonly activity: AdminActivityService,
  ) {}

  /** Every category, including hidden ones, so they can be switched back on. */
  async listCategories() {
    const rows = await this.prisma.category.findMany({
      orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
    });
    return rows.map((c) => ({
      id: c.id,
      name: c.name,
      slug: c.slug,
      sortOrder: c.sortOrder,
      isActive: c.isActive,
    }));
  }

  async listUsers(query: AdminUsersQueryDto, staff: StaffPrincipal) {
    const full = can(staff, 'customers:contact');
    const limit = query.limit ?? 20;
    const q = query.q?.trim();
    const match = { contains: q, mode: 'insensitive' as const };

    const base: Prisma.UserWhereInput = {
      deletedAt: null,
      ...(query.kind === 'BUYERS' ? { ordersAsBuyer: { some: {} } } : {}),
      ...(query.kind === 'SELLERS' ? { listings: { some: {} } } : {}),
    };
    const rows = await this.prisma.user.findMany({
      where: {
        ...base,
        ...(query.status ? { status: query.status } : {}),
        ...(q
          ? {
              OR: [
                { fullName: match },
                { username: match },
                // Searching hidden fields would reveal them a letter at a time.
                ...(full ? [{ email: match }, { phone: match }] : []),
              ],
            }
          : {}),
      },
      include: { _count: { select: { listings: true, ordersAsBuyer: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);

    const byStatus = await this.prisma.user.groupBy({
      by: ['status'],
      where: base,
      _count: { _all: true },
    });

    return {
      data: page.map((u) => ({
        id: u.id,
        fullName: u.fullName,
        username: u.username,
        avatarUrl: u.avatarUrl,
        email: full ? u.email : maskEmail(u.email),
        phone: full ? u.phone : maskPhone(u.phone),
        status: u.status,
        listingCount: u._count.listings,
        orderCount: u._count.ordersAsBuyer,
        createdAt: u.createdAt.toISOString(),
      })),
      meta: {
        nextCursor: rows.length > limit ? page[page.length - 1].id : null,
        counts: statusCounts(byStatus),
      },
    };
  }

  /** Everything the side panel shows about one buyer or seller. */
  async getUser(userId: string, staff: StaffPrincipal) {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      include: {
        wallet: true,
        _count: {
          select: { listings: true, ordersAsBuyer: true, reviewsReceived: true },
        },
      },
    });
    if (!user || user.deletedAt) throw new AdminUserNotFoundException();

    const canListings = can(staff, 'listings:view');
    const canOrders = can(staff, 'orders:view');
    const order = {
      select: { id: true, status: true, totalAed: true, createdAt: true },
      orderBy: { createdAt: 'desc' as const },
      take: 10,
    };
    const [listings, bought, sold] = await Promise.all([
      canListings
        ? this.prisma.listing.findMany({
            where: { sellerId: userId },
            select: { id: true, title: true, status: true, priceAed: true },
            orderBy: { createdAt: 'desc' },
            take: 10,
          })
        : [],
      canOrders
        ? this.prisma.order.findMany({ where: { buyerId: userId }, ...order })
        : [],
      canOrders
        ? this.prisma.order.findMany({
            where: { items: { some: { sellerId: userId } } },
            ...order,
          })
        : [],
    ]);

    const full = can(staff, 'customers:contact');
    const orderRow = (o: (typeof bought)[number]) => ({
      id: o.id,
      status: o.status,
      totalAed: o.totalAed.toFixed(2),
      createdAt: o.createdAt.toISOString(),
    });

    return {
      id: user.id,
      fullName: user.fullName,
      username: user.username,
      avatarUrl: user.avatarUrl,
      bio: user.bio,
      email: full ? user.email : maskEmail(user.email),
      phone: full ? user.phone : maskPhone(user.phone),
      status: user.status,
      isPhoneVerified: user.isPhoneVerified,
      isEmailVerified: user.isEmailVerified,
      ratingAvg: Number(user.ratingAvg),
      ratingCount: user.ratingCount,
      listingCount: user._count.listings,
      orderCount: user._count.ordersAsBuyer,
      createdAt: user.createdAt.toISOString(),
      lastActiveAt: user.lastActiveAt?.toISOString() ?? null,
      wallet:
        can(staff, 'finance:view') && user.wallet
          ? {
              balanceAed: user.wallet.balanceAed.toFixed(2),
              pendingAed: user.wallet.pendingAed.toFixed(2),
              onboardingComplete: user.wallet.onboardingComplete,
            }
          : null,
      listings: listings.map((l) => ({
        id: l.id,
        title: l.title,
        status: l.status,
        priceAed: l.priceAed?.toFixed(2) ?? null,
      })),
      ordersBought: bought.map(orderRow),
      ordersSold: sold.map(orderRow),
    };
  }

  async listListings(query: AdminListingsQueryDto) {
    const limit = query.limit ?? 20;
    const q = query.q?.trim();
    const match = { contains: q, mode: 'insensitive' as const };

    const rows = await this.prisma.listing.findMany({
      where: {
        ...(query.status ? { status: query.status } : {}),
        ...(q
          ? {
              OR: [
                { title: match },
                { brand: match },
                { seller: { username: match } },
              ],
            }
          : {}),
      },
      include: {
        images: { orderBy: { sortOrder: 'asc' }, take: 1 },
        seller: { select: { id: true, username: true } },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    const page = rows.slice(0, limit);
    const byStatus = await this.prisma.listing.groupBy({
      by: ['status'],
      _count: { _all: true },
    });
    return {
      data: page.map((l) => ({
        id: l.id,
        title: l.title,
        status: l.status,
        priceAed: l.priceAed?.toFixed(2) ?? null,
        mainImageUrl: l.images[0]?.url ?? null,
        seller: { id: l.seller.id, username: l.seller.username },
        removedByAdmin:
          l.status === ListingStatus.REMOVED &&
          typeof asAttrs(l.attributes).moderatedAt === 'string',
        createdAt: l.createdAt.toISOString(),
      })),
      meta: {
        nextCursor: rows.length > limit ? page[page.length - 1].id : null,
        counts: statusCounts(byStatus),
      },
    };
  }

  /** Reported listings, most reported first. */
  async listReports(query: AdminReportsQueryDto) {
    const limit = Math.min(query.limit ?? 20, 50);
    const cursor = decodeReportCursor(query.cursor);

    const rows = await this.prisma.listing.findMany({
      where: {
        AND: [
          {
            OR: [
              { status: ListingStatus.ACTIVE, openReportCount: { gt: 0 } },
              // Hidden pending a decision (by staff, or by an earlier rule).
              { status: ListingStatus.FLAGGED },
            ],
          },
          cursor
            ? {
                OR: [
                  { openReportCount: { lt: cursor.count } },
                  { openReportCount: cursor.count, id: { lt: cursor.id } },
                ],
              }
            : {},
        ],
      },
      include: {
        reports: {
          where: { resolvedAt: null },
          orderBy: { createdAt: 'desc' },
          take: 5,
          select: { reason: true },
        },
      },
      orderBy: [{ openReportCount: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const page = rows.slice(0, limit);
    const last = rows.length > limit ? page[page.length - 1] : null;

    return {
      data: page.map((listing) => {
        const attrs = asAttrs(listing.attributes);
        const reasons = listing.reports.map((r) => r.reason);
        if (!reasons.length && typeof attrs.flagReason === 'string') {
          reasons.push(attrs.flagReason);
        }
        const reportedAt =
          listing.lastReportedAt?.toISOString() ??
          (typeof attrs.flaggedAt === 'string'
            ? attrs.flaggedAt
            : listing.updatedAt.toISOString());
        return {
          listingId: listing.id,
          title: listing.title,
          status: listing.status,
          reportCount: listing.openReportCount,
          needsReview:
            listing.status === ListingStatus.FLAGGED ||
            listing.openReportCount >= REPORTS_FOR_REVIEW,
          flagReason: reasons[0] ?? null,
          reasons,
          reportedAt,
        };
      }),
      meta: {
        nextCursor: last
          ? encodeReportCursor({ count: last.openReportCount, id: last.id })
          : null,
      },
    };
  }

  /** How many listings are waiting for the team, for the admin panel alert. */
  async countReportsForReview() {
    return { needsReview: await this.countNeedingReview() };
  }

  private countNeedingReview(): Promise<number> {
    return this.prisma.listing.count({
      where: {
        OR: [
          {
            status: ListingStatus.ACTIVE,
            openReportCount: { gte: REPORTS_FOR_REVIEW },
          },
          { status: ListingStatus.FLAGGED },
        ],
      },
    });
  }

  async moderateListing(
    listingId: string,
    dto: ModerateListingDto,
    actorId: string,
  ) {
    const listing = await this.prisma.listing.findUnique({
      where: { id: listingId },
    });
    if (!listing) throw new AdminListingNotFoundException();

    const attrs = asAttrs(listing.attributes);
    // Sold items and unpublished drafts are never moderated, and a listing the
    // seller deleted themselves must not be brought back.
    const deletedBySeller =
      listing.status === ListingStatus.REMOVED &&
      typeof attrs.moderatedAt !== 'string';
    if (
      listing.status === ListingStatus.SOLD ||
      listing.status === ListingStatus.DRAFT ||
      deletedBySeller
    ) {
      throw new AdminListingNotModeratableException();
    }
    attrs.moderatedAt = new Date().toISOString();
    if (dto.note) attrs.moderationNote = dto.note;

    // Keeping or removing a listing is the decision on its open reports.
    const decided = dto.status !== AdminModerationStatus.FLAGGED;
    if (decided) {
      await this.prisma.listingReport.updateMany({
        where: { listingId, resolvedAt: null },
        data: { resolvedAt: new Date() },
      });
    }

    const updated = await this.prisma.listing.update({
      where: { id: listingId },
      data: {
        status: dto.status as ListingStatus,
        attributes: attrs as Prisma.InputJsonValue,
        ...(decided ? { openReportCount: 0 } : {}),
      },
      include: {
        images: { orderBy: { sortOrder: 'asc' } },
        category: true,
        seller: {
          select: {
            id: true,
            username: true,
            avatarUrl: true,
            ratingAvg: true,
          },
        },
      },
    });

    if (dto.status === ListingStatus.ACTIVE) {
      this.events.emit(ListingEvents.Changed, { listingId });
    } else {
      this.events.emit(ListingEvents.Removed, { listingId });
    }

    await this.notifySeller(listing, dto.status);
    await this.activity.record({
      actorId,
      action: 'listing.moderate',
      targetType: 'listing',
      targetId: listingId,
      details: {
        from: listing.status,
        to: dto.status,
        title: listing.title,
        ...(dto.note ? { note: dto.note } : {}),
      },
    });

    if (dto.note) {
      this.logger.log(
        `Listing ${listingId} moderated → ${dto.status}: ${dto.note}`,
      );
    }

    return {
      id: updated.id,
      title: updated.title,
      status: updated.status,
      priceAed: updated.priceAed?.toString() ?? null,
      condition: updated.condition,
      category: {
        id: updated.category.id,
        name: updated.category.name,
        slug: updated.category.slug,
      },
      seller: {
        id: updated.seller.id,
        username: updated.seller.username,
        avatarUrl: updated.seller.avatarUrl,
        ratingAvg: Number(updated.seller.ratingAvg),
      },
      images: updated.images.map((i) => ({
        url: i.url,
        sortOrder: i.sortOrder,
      })),
      attributes: updated.attributes,
      updatedAt: updated.updatedAt.toISOString(),
    };
  }

  /** Tells the seller when their listing is taken down or put back. */
  private async notifySeller(
    listing: { sellerId: string; title: string | null; status: ListingStatus },
    next: string,
  ): Promise<void> {
    const removed =
      next === ListingStatus.REMOVED &&
      listing.status !== ListingStatus.REMOVED;
    const restored =
      next === ListingStatus.ACTIVE &&
      listing.status === ListingStatus.REMOVED;
    if (!removed && !restored) return;

    const name = listing.title ? `“${listing.title}”` : 'Your listing';
    try {
      await this.notifications.dispatch({
        userId: listing.sellerId,
        type: 'SYSTEM',
        title: removed ? 'Listing removed' : 'Listing restored',
        body: removed
          ? `${name} was removed by our team. Contact us if you think this is a mistake.`
          : `${name} is visible to buyers again.`,
        data: { route: 'my-listings' },
        essential: true,
      });
    } catch (err) {
      this.logger.warn(`Moderation alert failed: ${(err as Error).message}`);
    }
  }

  async updateCategory(
    categoryId: string,
    dto: UpdateCategoryAdminDto,
    actorId: string,
  ) {
    const existing = await this.prisma.category.findUnique({
      where: { id: categoryId },
    });
    if (!existing) throw new AdminCategoryNotFoundException();

    const category = await this.prisma.category.update({
      where: { id: categoryId },
      data: {
        ...(dto.isActive !== undefined ? { isActive: dto.isActive } : {}),
        ...(dto.sortOrder !== undefined ? { sortOrder: dto.sortOrder } : {}),
      },
    });

    await this.activity.record({
      actorId,
      action: 'category.update',
      targetType: 'category',
      targetId: categoryId,
      details: { name: category.name, ...dto },
    });

    return {
      id: category.id,
      name: category.name,
      slug: category.slug,
      bannerUrl: category.bannerUrl,
      iconUrl: category.iconUrl,
      sortOrder: category.sortOrder,
      isActive: category.isActive,
      parentId: category.parentId,
    };
  }

  async updateUserStatus(
    userId: string,
    dto: UpdateUserStatusDto,
    staff: StaffPrincipal,
  ) {
    const existing = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!existing || existing.deletedAt) throw new AdminUserNotFoundException();
    const involvesBan =
      dto.status === UserStatus.BANNED || existing.status === UserStatus.BANNED;
    if (involvesBan && !can(staff, 'customers:ban')) {
      throw new ForbiddenException('Your role does not allow banning');
    }

    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { status: dto.status },
    });

    // Suspended/banned users lose access now, not when their access token expires.
    if (dto.status !== 'ACTIVE') {
      await this.tokens.endAllSessions(userId);
    }

    await this.activity.record({
      actorId: staff.id,
      action: 'user.status',
      targetType: 'user',
      targetId: userId,
      details: {
        from: existing.status,
        to: dto.status,
        name: user.fullName,
        ...(dto.note ? { note: dto.note } : {}),
      },
    });

    return { id: user.id, status: user.status };
  }

  async dashboard(staff: StaffPrincipal) {
    const now = new Date();
    const startOfToday = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const startOfWeek = new Date(startOfToday);
    startOfWeek.setUTCDate(startOfWeek.getUTCDate() - 7);

    // Paid for and not given back.
    const gmvStatuses: OrderStatus[] = [
      OrderStatus.PAID_HELD,
      OrderStatus.SHIPPED,
      OrderStatus.DELIVERED,
      OrderStatus.DISPUTED,
      OrderStatus.RELEASED,
    ];

    const [
      userCount,
      activeListings,
      ordersToday,
      ordersThisWeek,
      gmvAgg,
      pendingModerationCount,
      openDisputeCount,
    ] = await Promise.all([
      this.prisma.user.count({ where: { status: UserStatus.ACTIVE } }),
      this.prisma.listing.count({ where: { status: ListingStatus.ACTIVE } }),
      this.prisma.order.count({
        where: { createdAt: { gte: startOfToday } },
      }),
      this.prisma.order.count({
        where: { createdAt: { gte: startOfWeek } },
      }),
      this.prisma.order.aggregate({
        where: { status: { in: gmvStatuses } },
        _sum: { totalAed: true },
      }),
      this.countNeedingReview(),
      this.prisma.order.count({ where: { status: OrderStatus.DISPUTED } }),
    ]);

    const gmv = gmvAgg._sum.totalAed ?? new Decimal(0);

    const money = can(staff, 'finance:view');
    const byStatus = await this.prisma.order.groupBy({
      by: ['status'],
      _count: { _all: true },
    });

    // The last 14 UAE days, including today, with empty days filled in.
    let salesByDay: Array<{ date: string; salesAed: string }> | null = null;
    if (money) {
      const to = uaeDate(now);
      const from = uaeDate(new Date(now.getTime() - 13 * 86_400_000));
      const paid = await this.prisma.order.findMany({
        where: { payment: { is: { capturedAt: dayRange(from, to) } } },
        select: {
          status: true,
          totalAed: true,
          payment: { select: { capturedAt: true } },
        },
      });
      const totals = new Map<string, Decimal>();
      for (const o of paid) {
        if (o.status === 'REFUNDED' || o.status === 'CANCELLED') continue;
        const date = uaeDate(o.payment!.capturedAt!);
        totals.set(date, (totals.get(date) ?? new Decimal(0)).plus(o.totalAed));
      }
      salesByDay = Array.from({ length: 14 }, (_, i) => {
        const date = uaeDate(
          new Date(now.getTime() - (13 - i) * 86_400_000),
        );
        return { date, salesAed: (totals.get(date) ?? new Decimal(0)).toFixed(2) };
      });
    }

    return {
      ordersByStatus: Object.fromEntries(
        byStatus.map((s) => [s.status, s._count._all]),
      ),
      salesByDay,
      userCount,
      activeListings,
      ordersToday,
      ordersThisWeek,
      gmvAed: money ? gmv.toFixed(2) : null,
      pendingModerationCount,
      openDisputeCount,
    };
  }
}
