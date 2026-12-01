import { OrderStatus } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import {
  csvCell,
  dayRange,
  salesCsv,
  summariseSales,
  uaeDate,
  type SaleRow,
} from './admin-finance.util';

const row = (status: OrderStatus, total: number, paidAt: string): SaleRow => ({
  orderId: `o-${status}-${total}`,
  paidAt: new Date(paidAt),
  status,
  buyer: 'buyer',
  seller: 'seller',
  item: 'Item',
  totalAed: new Decimal(total),
  commissionAed: new Decimal(total).mul(0.1),
});

describe('sales reports', () => {
  const rows = [
    row(OrderStatus.RELEASED, 100, '2026-11-01T08:00:00Z'),
    row(OrderStatus.PAID_HELD, 200, '2026-11-01T09:00:00Z'),
    row(OrderStatus.REFUNDED, 50, '2026-11-02T09:00:00Z'),
  ];

  it('counts commission as earned only once released', () => {
    expect(summariseSales(rows)).toMatchObject({
      orders: 2,
      salesAed: '300.00',
      commissionEarnedAed: '10.00',
      commissionPendingAed: '20.00',
      sellerProceedsAed: '90.00',
      refundedOrders: 1,
      refundedAed: '50.00',
    });
  });

  it('groups by UAE calendar day', () => {
    // 21:30 UTC is already the next day in the UAE.
    expect(uaeDate(new Date('2026-11-01T21:30:00Z'))).toBe('2026-11-02');
    expect(summariseSales(rows).days).toEqual([
      {
        date: '2026-11-01',
        orders: 2,
        salesAed: '300.00',
        commissionEarnedAed: '10.00',
      },
    ]);
  });

  it('covers whole days, including the last one', () => {
    const { gte, lt } = dayRange('2026-11-01', '2026-11-01');
    expect(gte.toISOString()).toBe('2026-10-31T20:00:00.000Z');
    expect(lt.toISOString()).toBe('2026-11-01T20:00:00.000Z');
  });

  it('quotes cells and defuses spreadsheet formulas', () => {
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('=HYPERLINK("x")')).toBe('"\'=HYPERLINK(""x"")"');
    expect(salesCsv(rows).split('\r\n')).toHaveLength(5);
  });
});
