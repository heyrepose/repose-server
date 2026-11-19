import { UnauthorizedException } from '@nestjs/common';
import { JwtStrategy } from './jwt.strategy';
import type { TokensService } from '../tokens.service';

const config = {
  get: (key: string) => (key === 'JWT_ACCESS_SECRET' ? 'test-secret' : undefined),
};

function build(isRevoked: jest.Mock): JwtStrategy {
  return new JwtStrategy(config as never, { isAccessTokenRevoked: isRevoked } as unknown as TokensService);
}

describe('JwtStrategy.validate', () => {
  it('maps a valid payload to the request user', async () => {
    const strategy = build(jest.fn().mockResolvedValue(false));
    await expect(
      strategy.validate({ sub: 'u1', role: 'USER', email: 'a@b.c', phone: null, iat: 100 }),
    ).resolves.toEqual({ id: 'u1', role: 'USER', email: 'a@b.c', phone: null });
  });

  it('rejects a payload without a subject', async () => {
    const strategy = build(jest.fn());
    await expect(strategy.validate({ role: 'USER' } as never)).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
  });

  it('rejects a token issued before the user was banned / changed password', async () => {
    const isRevoked = jest.fn().mockResolvedValue(true);
    const strategy = build(isRevoked);
    await expect(strategy.validate({ sub: 'u1', role: 'USER', iat: 50 })).rejects.toBeInstanceOf(
      UnauthorizedException,
    );
    expect(isRevoked).toHaveBeenCalledWith('u1', 50);
  });

  it('fails open when Redis is unavailable (short-lived tokens; refresh needs Redis anyway)', async () => {
    const strategy = build(jest.fn().mockRejectedValue(new Error('ECONNREFUSED')));
    await expect(strategy.validate({ sub: 'u1', role: 'USER', iat: 50 })).resolves.toMatchObject({
      id: 'u1',
    });
  });
});
