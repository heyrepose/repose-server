import { OrderStatus } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';

/** Reports run on UAE calendar days (UTC+4, no daylight saving). */
const UAE_OFFSET = '+04:00';

export interface SaleRow {
  orderId: string;
  paidAt: Date;
  status: OrderStatus;
  buyer: string;
  seller: string;
  item: string;
  totalAed: Decimal;
  commissionAed: Decimal;
}

/** The instants that bound a range of whole days, `to` included. */
export function dayRange(from: string, to: string): { gte: Date; lt: Date } {
  const gte = new Date(`${from}T00:00:00${UAE_OFFSET}`);
  const lt = new Date(`${to}T00:00:00${UAE_OFFSET}`);
  lt.setUTCDate(lt.getUTCDate() + 1);
  return { gte, lt };
}

export function uaeDate(instant: Date): string {
  return new Date(instant.getTime() + 4 * 60 * 60_000)
    .toISOString()
    .slice(0, 10);
}

/**
 * Totals for paid orders. Commission is earned once an order is released; until
 * then it is only expected. Refunded sales count towards neither.
 */
export function summariseSales(rows: SaleRow[]) {
  const zero = () => new Decimal(0);
  const total = {
    orders: 0,
    sales: zero(),
    commissionEarned: zero(),
    commissionPending: zero(),
    sellerProceeds: zero(),
    refunds: 0,
    refunded: zero(),
  };
  const days = new Map<
    string,
    { orders: number; sales: Decimal; commissionEarned: Decimal }
  >();

  for (const row of rows) {
    if (
      row.status === OrderStatus.REFUNDED ||
      row.status === OrderStatus.CANCELLED
    ) {
      total.refunds += 1;
      total.refunded = total.refunded.plus(row.totalAed);
      continue;
    }
    const date = uaeDate(row.paidAt);
    const day = days.get(date) ?? {
      orders: 0,
      sales: zero(),
      commissionEarned: zero(),
    };
    total.orders += 1;
    total.sales = total.sales.plus(row.totalAed);
    day.orders += 1;
    day.sales = day.sales.plus(row.totalAed);

    if (row.status === OrderStatus.RELEASED) {
      total.commissionEarned = total.commissionEarned.plus(row.commissionAed);
      total.sellerProceeds = total.sellerProceeds.plus(
        row.totalAed.minus(row.commissionAed),
      );
      day.commissionEarned = day.commissionEarned.plus(row.commissionAed);
    } else {
      total.commissionPending = total.commissionPending.plus(row.commissionAed);
    }
    days.set(date, day);
  }

  return {
    orders: total.orders,
    salesAed: total.sales.toFixed(2),
    commissionEarnedAed: total.commissionEarned.toFixed(2),
    commissionPendingAed: total.commissionPending.toFixed(2),
    sellerProceedsAed: total.sellerProceeds.toFixed(2),
    refundedOrders: total.refunds,
    refundedAed: total.refunded.toFixed(2),
    days: [...days.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([date, d]) => ({
        date,
        orders: d.orders,
        salesAed: d.sales.toFixed(2),
        commissionEarnedAed: d.commissionEarned.toFixed(2),
      })),
  };
}

/** Quotes a CSV cell, and stops spreadsheets running it as a formula. */
export function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function salesCsv(rows: SaleRow[]): string {
  const header = [
    'Order ID',
    'Paid date (UAE)',
    'Status',
    'Item',
    'Buyer',
    'Seller',
    'Total AED',
    'Commission AED',
    'Seller proceeds AED',
    'Commission earned',
  ];
  const lines = rows.map((r) => {
    const refunded =
      r.status === OrderStatus.REFUNDED || r.status === OrderStatus.CANCELLED;
    return [
      r.orderId,
      uaeDate(r.paidAt),
      r.status,
      r.item,
      r.buyer,
      r.seller,
      r.totalAed.toFixed(2),
      refunded ? '0.00' : r.commissionAed.toFixed(2),
      refunded ? '0.00' : r.totalAed.minus(r.commissionAed).toFixed(2),
      r.status === OrderStatus.RELEASED ? 'Yes' : 'No',
    ]
      .map(csvCell)
      .join(',');
  });
  return [header.map(csvCell).join(','), ...lines].join('\r\n') + '\r\n';
}
