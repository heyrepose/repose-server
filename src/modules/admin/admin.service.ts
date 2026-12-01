import { Injectable, Logger } from '@nestjs/common';
import { EventEmitter2 } from '@nestjs/event-emitter';
import {
  ListingStatus,
  OrderStatus,
  Prisma,
  UserRole,
  UserStatus,
} from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import { PrismaService } from '../../prisma/prisma.service';
import { TokensService } from '../auth/tokens.service';
import { NotificationsService } from '../notifications/notifications.service';
import { ListingEvents } from '../search/search.constants';
import {
  AdminCategoryNotFoundException,
  AdminListingNotFoundException,
  AdminListingNotModeratableException,
  AdminUserNotFoundException,
  AdminUserProtectedException,
} from './admin.errors';
import {
  AdminListingsQueryDto,
  AdminReportsQueryDto,
  AdminUsersQueryDto,
  ModerateListingDto,
  UpdateCategoryAdminDto,
  UpdateUserStatusDto,
} from './dto/admin.dto';

interface ReportCursor {
  updatedAt: string;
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
      typeof parsed?.updatedAt === 'string' &&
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

@Injectable()
export class AdminService {
  private readonly logger = new Logger(AdminService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly events: EventEmitter2,
    private readonly tokens: TokensService,
    private readonly notifications: NotificationsService,
  ) {}

  async listUsers(query: AdminUsersQueryDto) {
    const limit = query.limit ?? 20;
    const q = query.q?.trim();
    const match = { contains: q, mode: 'insensitive' as const };

    const rows = await this.prisma.user.findMany({
      where: {
        deletedAt: null,
        ...(query.status ? { status: query.status } : {}),
        ...(q
          ? {
              OR: [
                { fullName: match },
                { username: match },
                { email: match },
                { phone: match },
              ],
            }
          : {}),
      },
      include: { _count: { select: { listings: true } } },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });

    const page = rows.slice(0, limit);
    return {
      data: page.map((u) => ({
        id: u.id,
        fullName: u.fullName,
        username: u.username,
        email: u.email,
        phone: u.phone,
        role: u.role,
        status: u.status,
        listingCount: u._count.listings,
        createdAt: u.createdAt.toISOString(),
      })),
      meta: {
        nextCursor: rows.length > limit ? page[page.length - 1].id : null,
      },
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
      },
    };
  }

  async listReports(query: AdminReportsQueryDto) {
    const limit = Math.min(query.limit ?? 20, 50);
    const cursor = decodeReportCursor(query.cursor);

    const where: Prisma.ListingWhereInput = {
      status: ListingStatus.FLAGGED,
      ...(cursor
        ? {
            OR: [
              { updatedAt: { lt: new Date(cursor.updatedAt) } },
              {
                updatedAt: new Date(cursor.updatedAt),
                id: { lt: cursor.id },
              },
            ],
          }
        : {}),
    };

    const rows = await this.prisma.listing.findMany({
      where,
      orderBy: [{ updatedAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });

    const page = rows.slice(0, limit);
    const next = rows.length > limit ? rows[limit - 1] : null;

    return {
      data: page.map((listing) => {
        const attrs = asAttrs(listing.attributes);
        const flagReason =
          typeof attrs.flagReason === 'string' ? attrs.flagReason : null;
        const reportedAt =
          typeof attrs.flaggedAt === 'string'
            ? attrs.flaggedAt
            : listing.updatedAt.toISOString();
        return {
          listingId: listing.id,
          title: listing.title,
          flagReason,
          reportedAt,
        };
      }),
      meta: {
        nextCursor: next
          ? encodeReportCursor({
              updatedAt: next.updatedAt.toISOString(),
              id: next.id,
            })
          : null,
      },
    };
  }

  async moderateListing(listingId: string, dto: ModerateListingDto) {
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

    const updated = await this.prisma.listing.update({
      where: { id: listingId },
      data: {
        status: dto.status as ListingStatus,
        attributes: attrs as Prisma.InputJsonValue,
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

  async updateCategory(categoryId: string, dto: UpdateCategoryAdminDto) {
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
    actorId: string,
  ) {
    const existing = await this.prisma.user.findUnique({ where: { id: userId } });
    if (!existing || existing.deletedAt) throw new AdminUserNotFoundException();
    // Stops an admin locking themselves or another admin out.
    if (
      dto.status !== UserStatus.ACTIVE &&
      (existing.role === UserRole.ADMIN || userId === actorId)
    ) {
      throw new AdminUserProtectedException();
    }

    const user = await this.prisma.user.update({
      where: { id: userId },
      data: { status: dto.status },
    });

    // Suspended/banned users lose access now, not when their access token expires.
    if (dto.status !== 'ACTIVE') {
      await this.tokens.endAllSessions(userId);
    }

    this.logger.log(
      `User ${userId} status → ${dto.status} by ${actorId}` +
        (dto.note ? `: ${dto.note}` : ''),
    );

    return {
      id: user.id,
      email: user.email,
      phone: user.phone,
      fullName: user.fullName,
      username: user.username,
      role: user.role,
      status: user.status,
      createdAt: user.createdAt.toISOString(),
    };
  }

  async dashboard() {
    const now = new Date();
    const startOfToday = new Date(
      Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()),
    );
    const startOfWeek = new Date(startOfToday);
    startOfWeek.setUTCDate(startOfWeek.getUTCDate() - 7);

    const gmvStatuses: OrderStatus[] = [
      OrderStatus.RELEASED,
      OrderStatus.PAID_HELD,
    ];

    const [
      userCount,
      activeListings,
      ordersToday,
      ordersThisWeek,
      gmvAgg,
      pendingModerationCount,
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
      this.prisma.listing.count({ where: { status: ListingStatus.FLAGGED } }),
    ]);

    const gmv = gmvAgg._sum.totalAed ?? new Decimal(0);

    return {
      userCount,
      activeListings,
      ordersToday,
      ordersThisWeek,
      gmvAed: gmv.toFixed(2),
      pendingModerationCount,
    };
  }
}
