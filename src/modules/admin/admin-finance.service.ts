import { Injectable } from '@nestjs/common';
import { Prisma, WalletTxStatus, WalletTxType } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import { AdminActivityService } from './admin-activity.service';
import {
  dayRange,
  salesCsv,
  summariseSales,
  type SaleRow,
} from './admin-finance.util';
import { AdminDateRangeException } from './admin.errors';
import { FinanceQueryDto } from './dto/admin.dto';

/** Keeps one report within what the server can build in memory. */
const MAX_DAYS = 366;
const MAX_ROWS = 20_000;

@Injectable()
export class AdminFinanceService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly activity: AdminActivityService,
  ) {}

  private range({ from, to }: FinanceQueryDto) {
    const range = dayRange(from, to);
    const days = (range.lt.getTime() - range.gte.getTime()) / 86_400_000;
    if (!(days >= 1 && days <= MAX_DAYS)) throw new AdminDateRangeException();
    return range;
  }

  /** Every order paid for within the range, oldest first. */
  private async sales(range: { gte: Date; lt: Date }) {
    const orders = await this.prisma.order.findMany({
      where: { payment: { is: { capturedAt: range } } },
      include: {
        payment: true,
        buyer: { select: { fullName: true, username: true } },
        items: { include: { listing: { select: { title: true } } } },
      },
      orderBy: { payment: { capturedAt: 'asc' } },
      take: MAX_ROWS + 1,
    });
    const page = orders.slice(0, MAX_ROWS);
    const sellers = await this.prisma.user.findMany({
      where: {
        id: { in: page.flatMap((o) => o.items.map((i) => i.sellerId)) },
      },
      select: { id: true, fullName: true, username: true },
    });
    const name = new Map(sellers.map((s) => [s.id, s.username ?? s.fullName]));

    const rows: SaleRow[] = page.map((o) => ({
      orderId: o.id,
      paidAt: o.payment!.capturedAt!,
      status: o.status,
      buyer: o.buyer.username ?? o.buyer.fullName,
      seller: name.get(o.items[0]?.sellerId ?? '') ?? '',
      item: o.items.map((i) => i.listing.title ?? 'Item').join('; '),
      totalAed: o.totalAed,
      commissionAed: o.commissionAed,
    }));
    return { rows, truncated: orders.length > MAX_ROWS };
  }

  async summary(query: FinanceQueryDto) {
    const range = this.range(query);
    const { rows, truncated } = await this.sales(range);
    const sum = async (where: Prisma.WalletTransactionWhereInput) => {
      const result = await this.prisma.walletTransaction.aggregate({
        where: {
          type: WalletTxType.WITHDRAWAL,
          createdAt: range,
          ...where,
        },
        _sum: { amountAed: true },
        _count: true,
      });
      return {
        count: result._count,
        amountAed: (result._sum.amountAed ?? new Prisma.Decimal(0)).toFixed(2),
      };
    };
    const [paid, pending, wallets] = await Promise.all([
      sum({ status: WalletTxStatus.COMPLETED }),
      sum({ status: WalletTxStatus.PENDING }),
      this.prisma.sellerWallet.aggregate({
        _sum: { balanceAed: true, pendingAed: true },
      }),
    ]);

    return {
      from: query.from,
      to: query.to,
      ...summariseSales(rows),
      truncated,
      withdrawals: paid,
      withdrawalsPending: pending,
      // As of now, not of the range.
      owedToSellersAed: new Prisma.Decimal(wallets._sum.balanceAed ?? 0)
        .plus(wallets._sum.pendingAed ?? 0)
        .toFixed(2),
    };
  }

  async export(query: FinanceQueryDto, actorId: string) {
    const { rows, truncated } = await this.sales(this.range(query));
    await this.activity.record({
      actorId,
      action: 'report.export',
      targetType: 'report',
      details: { from: query.from, to: query.to, rows: rows.length },
    });
    return {
      filename: `repose-sales-${query.from}-to-${query.to}.csv`,
      csv: salesCsv(rows),
      rows: rows.length,
      truncated,
    };
  }
}
