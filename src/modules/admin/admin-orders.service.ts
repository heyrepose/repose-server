import { Injectable } from '@nestjs/common';
import { Prisma, WalletTxType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { OrdersService } from '../orders/orders.service';
import { OrderNotFoundException } from '../orders/orders.errors';
import { AdminActivityService } from './admin-activity.service';
import {
  can,
  maskEmail,
  maskPhone,
  StaffPrincipal,
} from './admin.permissions';
import { dayRange } from './admin-finance.util';
import { AdminOrdersQueryDto, ResolveDisputeDto } from './dto/admin.dto';

const PERSON = {
  select: {
    id: true,
    fullName: true,
    username: true,
    email: true,
    phone: true,
  },
} as const;

type Person = {
  id: string;
  fullName: string;
  username: string | null;
  email: string | null;
  phone: string | null;
};

@Injectable()
export class AdminOrdersService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly orders: OrdersService,
    private readonly activity: AdminActivityService,
  ) {}

  private person(user: Person | undefined, staff: StaffPrincipal) {
    if (!user) return null;
    const full = can(staff, 'customers:contact');
    return {
      id: user.id,
      fullName: user.fullName,
      username: user.username,
      email: full ? user.email : maskEmail(user.email),
      phone: full ? user.phone : maskPhone(user.phone),
    };
  }

  async list(query: AdminOrdersQueryDto) {
    const limit = query.limit ?? 20;
    const q = query.q?.trim().replace(/^#/, '');
    const match = { contains: q, mode: 'insensitive' as const };

    let sellerIds: string[] = [];
    if (q) {
      const people = await this.prisma.user.findMany({
        where: { OR: [{ username: match }, { fullName: match }] },
        select: { id: true },
        take: 50,
      });
      sellerIds = people.map((p) => p.id);
    }

    const created =
      query.from || query.to
        ? {
            createdAt: dayRange(
              query.from ?? '2000-01-01',
              query.to ?? '2999-01-01',
            ),
          }
        : {};
    const where: Prisma.OrderWhereInput = {
      ...(query.status ? { status: query.status } : {}),
      ...created,
      ...(q
        ? {
            OR: [
              // The panel shows the first eight characters of an order id.
              { id: { startsWith: q.toLowerCase() } },
              { buyerId: { in: sellerIds } },
              { items: { some: { sellerId: { in: sellerIds } } } },
              { items: { some: { listing: { title: match } } } },
            ],
          }
        : {}),
    };

    const rows = await this.prisma.order.findMany({
      where,
      include: {
        buyer: { select: { fullName: true, username: true } },
        items: {
          include: {
            listing: {
              select: {
                title: true,
                images: { orderBy: { sortOrder: 'asc' }, take: 1 },
              },
            },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    });
    const page = rows.slice(0, limit);
    const byStatus = await this.prisma.order.groupBy({
      by: ['status'],
      _count: { _all: true },
    });
    const counts: Record<string, number> = { ALL: 0 };
    for (const group of byStatus) {
      counts[group.status] = group._count._all;
      counts.ALL += group._count._all;
    }

    const sellers = await this.prisma.user.findMany({
      where: {
        id: { in: page.flatMap((o) => o.items.map((i) => i.sellerId)) },
      },
      select: { id: true, fullName: true, username: true },
    });
    const sellerName = new Map(
      sellers.map((s) => [s.id, s.username ?? s.fullName]),
    );

    return {
      data: page.map((o) => ({
        id: o.id,
        status: o.status,
        totalAed: o.totalAed.toFixed(2),
        title: o.items[0]?.listing.title ?? null,
        mainImageUrl: o.items[0]?.listing.images[0]?.url ?? null,
        buyer: o.buyer.username ?? o.buyer.fullName,
        seller: sellerName.get(o.items[0]?.sellerId ?? '') ?? null,
        createdAt: o.createdAt.toISOString(),
      })),
      meta: {
        nextCursor: rows.length > limit ? page[page.length - 1].id : null,
        counts,
      },
    };
  }

  async detail(orderId: string, staff: StaffPrincipal) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        buyer: PERSON,
        payment: true,
        items: {
          include: {
            listing: {
              select: {
                id: true,
                title: true,
                images: { orderBy: { sortOrder: 'asc' }, take: 1 },
              },
            },
          },
        },
        statusHistory: { orderBy: { createdAt: 'asc' } },
      },
    });
    if (!order) throw new OrderNotFoundException();

    const people = await this.prisma.user.findMany({
      where: {
        id: {
          in: [
            ...order.items.map((i) => i.sellerId),
            ...order.statusHistory.flatMap((h) => h.actorId ?? []),
            ...(order.disputeResolvedById ? [order.disputeResolvedById] : []),
          ],
        },
      },
      ...PERSON,
    });
    const byId = new Map(people.map((p) => [p.id, p]));
    // History entries and dispute decisions may be by an employee.
    const employees = await this.prisma.staff.findMany({
      where: {
        id: {
          in: [
            ...order.statusHistory.flatMap((h) => h.actorId ?? []),
            ...(order.disputeResolvedById ? [order.disputeResolvedById] : []),
          ],
        },
      },
      select: { id: true, fullName: true },
    });
    const staffName = new Map(employees.map((e) => [e.id, e.fullName]));
    const actorName = (id: string | null) =>
      id ? (staffName.get(id) ?? byId.get(id)?.fullName ?? null) : null;
    const credits = await this.prisma.walletTransaction.findMany({
      where: { type: WalletTxType.SALE_CREDIT, referenceOrderId: orderId },
    });

    const conversation = order.items[0]
      ? await this.prisma.conversation.findFirst({
          where: {
            listingId: order.items[0].listingId,
            buyerId: order.buyerId,
          },
          select: { id: true },
        })
      : null;

    const full = can(staff, 'customers:contact');
    const money = can(staff, 'finance:view');

    return {
      id: order.id,
      status: order.status,
      totalAed: order.totalAed.toFixed(2),
      commissionAed: money ? order.commissionAed.toFixed(2) : null,
      createdAt: order.createdAt.toISOString(),
      buyer: this.person(order.buyer, staff),
      seller: this.person(byId.get(order.items[0]?.sellerId ?? ''), staff),
      items: order.items.map((i) => ({
        listingId: i.listing.id,
        title: i.listing.title,
        mainImageUrl: i.listing.images[0]?.url ?? null,
        priceAed: i.priceAed.toFixed(2),
      })),
      delivery: {
        name: full ? order.shipName : null,
        line1: full ? order.shipLine1 : null,
        line2: full ? order.shipLine2 : null,
        phone: full ? order.shipPhone : maskPhone(order.shipPhone),
        city: order.shipCity,
        emirate: order.shipEmirate,
        courierName: order.courierName,
        trackingNumber: order.trackingNumber,
        shippedAt: order.shippedAt?.toISOString() ?? null,
        deliveredAt: order.deliveredAt?.toISOString() ?? null,
      },
      payment: order.payment
        ? {
            status: order.payment.status,
            providerIntentId: money ? order.payment.providerIntentId : null,
            capturedAt: order.payment.capturedAt?.toISOString() ?? null,
            refundedAt: order.payment.refundedAt?.toISOString() ?? null,
          }
        : null,
      sellerCreditedAed:
        money && credits.length
          ? credits
              .reduce((sum, c) => sum + Number(c.amountAed), 0)
              .toFixed(2)
          : null,
      dispute: order.disputeReason
        ? {
            reason: order.disputeReason,
            open: order.status === 'DISPUTED',
            resolution: order.disputeResolution,
            resolutionNote: order.disputeResolutionNote,
            resolvedAt: order.disputeResolvedAt?.toISOString() ?? null,
            resolvedBy: actorName(order.disputeResolvedById),
          }
        : null,
      history: order.statusHistory.map((h) => ({
        status: h.status,
        note: h.note,
        actor: actorName(h.actorId),
        createdAt: h.createdAt.toISOString(),
      })),
      hasConversation: Boolean(conversation),
    };
  }

  async resolveDispute(
    orderId: string,
    staff: StaffPrincipal,
    dto: ResolveDisputeDto,
  ) {
    await this.orders.resolveDispute(
      orderId,
      staff.id,
      dto.resolution,
      dto.note,
    );
    await this.activity.record({
      actorId: staff.id,
      action: 'dispute.resolve',
      targetType: 'order',
      targetId: orderId,
      details: { resolution: dto.resolution, note: dto.note },
    });
    return this.detail(orderId, staff);
  }
}
