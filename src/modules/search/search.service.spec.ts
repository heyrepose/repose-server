import { SearchService } from './search.service';

describe('SearchService Postgres fallback', () => {
  it('keeps the brand, size and keyword filters together', async () => {
    const findMany = jest.fn().mockResolvedValue([]);
    const prisma = {
      listing: {
        findMany,
        count: jest.fn().mockResolvedValue(0),
        groupBy: jest.fn().mockResolvedValue([]),
      },
    };
    const provider = {
      search: jest.fn().mockRejectedValue(new Error('search is down')),
    };
    const service = new SearchService(
      prisma as never,
      {} as never,
      {} as never,
      provider as never,
    );

    await service.searchListings({
      q: 'coat',
      brand: ['Burberry', 'Gucci'],
      size: ['M'],
    });

    const { where } = findMany.mock.calls[0][0];
    expect(where.AND).toHaveLength(3);
    expect(where.AND[0].OR).toHaveLength(2);
    expect(where.AND[1].OR).toHaveLength(1);
    expect(where.AND[2].OR).toHaveLength(3);
  });
});
