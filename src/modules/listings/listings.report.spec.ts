import { ListingStatus } from '@prisma/client';
import { ListingsService } from './listings.service';

describe('ListingsService.report', () => {
  let prisma: {
    listing: { findUnique: jest.Mock; update: jest.Mock };
    listingReport: { createMany: jest.Mock };
    $transaction: jest.Mock;
  };
  let events: { emit: jest.Mock };
  let service: ListingsService;

  beforeEach(() => {
    prisma = {
      listing: {
        findUnique: jest.fn().mockResolvedValue({
          id: 'listing-1',
          sellerId: 'seller-1',
          status: ListingStatus.ACTIVE,
        }),
        update: jest.fn(),
      },
      listingReport: { createMany: jest.fn().mockResolvedValue({ count: 1 }) },
      $transaction: jest.fn((run: (tx: unknown) => unknown) => run(prisma)),
    };
    events = { emit: jest.fn() };
    service = new ListingsService(
      prisma as never,
      {} as never,
      events as never,
      {} as never,
    );
  });

  const report = (userId = 'buyer-1') =>
    service.report(userId, 'listing-1', { reason: 'SPAM' });

  it('records the report and leaves the listing live', async () => {
    await expect(report()).resolves.toMatchObject({ status: ListingStatus.ACTIVE });

    const { data } = prisma.listing.update.mock.calls[0][0];
    expect(data.openReportCount).toEqual({ increment: 1 });
    expect(data.status).toBeUndefined();
    // Nothing is pulled out of search.
    expect(events.emit).not.toHaveBeenCalled();
  });

  it('does not count the same person twice', async () => {
    prisma.listingReport.createMany.mockResolvedValue({ count: 0 });
    await report();
    expect(prisma.listing.update).not.toHaveBeenCalled();
  });

  it('refuses a report of your own listing', async () => {
    await expect(report('seller-1')).rejects.toMatchObject({
      errorCode: 'LISTING_CANNOT_REPORT_OWN',
    });
    expect(prisma.listingReport.createMany).not.toHaveBeenCalled();
  });
});
