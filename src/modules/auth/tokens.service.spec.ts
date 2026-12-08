import { JwtService } from '@nestjs/jwt';
import { TokensService } from './tokens.service';
import { RefreshInvalidException } from './auth.errors';
import type { RedisService } from '../../redis/redis.service';
import type { JwtPayload } from './strategies/jwt.strategy';

/** Minimal in-memory Redis fake covering the surface TokensService uses. */
class FakeRedis {
  private kv = new Map<string, string>();
  private sets = new Map<string, Set<string>>();

  async get(k: string) {
    return this.kv.get(k) ?? null;
  }
  async set(k: string, v: string) {
    this.kv.set(k, v);
  }
  async del(...keys: string[]) {
    for (const k of keys) {
      this.kv.delete(k);
      this.sets.delete(k);
    }
  }
  async sadd(k: string, m: string) {
    if (!this.sets.has(k)) this.sets.set(k, new Set());
    this.sets.get(k)!.add(m);
  }
  async srem(k: string, m: string) {
    this.sets.get(k)?.delete(m);
  }
  async smembers(k: string) {
    return Array.from(this.sets.get(k) ?? []);
  }
}

describe('TokensService', () => {
  const config = {
    get: (key: string) => {
      const map: Record<string, unknown> = {
        JWT_ACCESS_SECRET: 'test-secret',
        JWT_ACCESS_TTL: 900,
        JWT_REFRESH_TTL: 2592000,
        JWT_ACCESS_PRIVATE_KEY: undefined,
      };
      return map[key];
    },
  };

  const payload: JwtPayload = { sub: 'user-1', role: 'USER' };
  let service: TokensService;
  let redis: FakeRedis;

  const buildPayload = async (): Promise<JwtPayload> => payload;

  beforeEach(() => {
    redis = new FakeRedis();
    service = new TokensService(
      new JwtService({}),
      redis as unknown as RedisService,
      config as never,
      { emit: jest.fn() } as never,
    );
  });

  it('issues a valid access + refresh pair', async () => {
    const pair = await service.issueTokenPair(payload);
    expect(pair.accessToken.split('.')).toHaveLength(3);
    expect(pair.refreshToken.startsWith('user-1.')).toBe(true);
  });

  it('rotates a refresh token and invalidates the old one', async () => {
    const { refreshToken } = await service.issueTokenPair(payload);
    const rotated = await service.rotate(refreshToken, buildPayload);
    expect(rotated.refreshToken).not.toEqual(refreshToken);

    // Old token is now unknown -> reuse -> revoke all -> throws.
    await expect(service.rotate(refreshToken, buildPayload)).rejects.toBeInstanceOf(
      RefreshInvalidException,
    );
  });

  it('detects reuse and revokes the whole chain', async () => {
    const { refreshToken } = await service.issueTokenPair(payload);
    const rotated = await service.rotate(refreshToken, buildPayload);

    // Replaying the original (already-rotated) token triggers reuse detection...
    await expect(service.rotate(refreshToken, buildPayload)).rejects.toBeInstanceOf(
      RefreshInvalidException,
    );
    // ...which also invalidates the freshly rotated token.
    await expect(service.rotate(rotated.refreshToken, buildPayload)).rejects.toBeInstanceOf(
      RefreshInvalidException,
    );
  });

  it('rejects malformed refresh tokens', async () => {
    await expect(service.rotate('garbage', buildPayload)).rejects.toBeInstanceOf(
      RefreshInvalidException,
    );
  });

  it('revoke ignores a token whose secret does not match (cannot log others out by guessing ids)', async () => {
    const { refreshToken } = await service.issueTokenPair(payload);
    const [userId, tokenId] = refreshToken.split('.');
    await service.revoke(`${userId}.${tokenId}.${'0'.repeat(64)}`);
    // still valid
    await expect(service.rotate(refreshToken, buildPayload)).resolves.toBeDefined();
  });

  describe('sessions', () => {
    it('lists live sessions with client details and marks the current one', async () => {
      const a = await service.issueTokenPair(payload, { ip: '1.1.1.1', userAgent: 'Chrome' });
      await service.issueTokenPair(payload, { ip: '2.2.2.2', userAgent: 'Safari' });

      const sessions = await service.listSessions('user-1', a.refreshToken);
      expect(sessions).toHaveLength(2);
      expect(sessions.filter((s) => s.current)).toHaveLength(1);
      expect(sessions.find((s) => s.current)?.ip).toBe('1.1.1.1');
      expect(sessions.map((s) => s.userAgent).sort()).toEqual(['Chrome', 'Safari']);
    });

    it('keeps the original createdAt across rotation but replaces the session id', async () => {
      const first = await service.issueTokenPair(payload, { ip: '1.1.1.1' });
      const [before] = await service.listSessions('user-1');
      const rotated = await service.rotate(first.refreshToken, buildPayload, { ip: '9.9.9.9' });

      const after = await service.listSessions('user-1', rotated.refreshToken);
      expect(after).toHaveLength(1);
      expect(after[0].id).not.toBe(before.id);
      expect(after[0].createdAt).toBe(before.createdAt);
      expect(after[0].ip).toBe('9.9.9.9');
    });

    it('revokes a single session by id', async () => {
      const a = await service.issueTokenPair(payload);
      const b = await service.issueTokenPair(payload);
      const [{ id }] = (await service.listSessions('user-1', a.refreshToken)).filter((s) => s.current);

      expect(await service.revokeSession('user-1', id)).toBe(true);
      expect(await service.revokeSession('user-1', id)).toBe(false);
      // The other device's session is untouched.
      await expect(service.rotate(b.refreshToken, buildPayload)).resolves.toBeDefined();
    });

    it("does not let one user revoke another user's session id", async () => {
      const a = await service.issueTokenPair(payload);
      const [{ id }] = await service.listSessions('user-1', a.refreshToken);
      expect(await service.revokeSession('someone-else', id)).toBe(false);
    });
  });

  describe('access token invalidation', () => {
    it('marks tokens issued before the invalidation as revoked', async () => {
      const iatBefore = Math.floor(Date.now() / 1000) - 10;
      expect(await service.isAccessTokenRevoked('user-1', iatBefore)).toBe(false);

      await service.invalidateAccessTokens('user-1');

      expect(await service.isAccessTokenRevoked('user-1', iatBefore)).toBe(true);
      // a token issued at/after the invalidation (e.g. the fresh one after a password change) stays valid
      expect(await service.isAccessTokenRevoked('user-1', Math.floor(Date.now() / 1000))).toBe(
        false,
      );
    });

    it('treats a token with no iat as revoked once invalidated', async () => {
      await service.invalidateAccessTokens('user-1');
      expect(await service.isAccessTokenRevoked('user-1', undefined)).toBe(true);
    });

    it('is scoped to the user', async () => {
      await service.invalidateAccessTokens('user-1');
      expect(await service.isAccessTokenRevoked('user-2', 1)).toBe(false);
    });

    it('endAllSessions kills refresh tokens and outstanding access tokens', async () => {
      const { refreshToken } = await service.issueTokenPair(payload);
      await service.endAllSessions('user-1');

      expect(await service.listSessions('user-1')).toHaveLength(0);
      await expect(service.rotate(refreshToken, buildPayload)).rejects.toBeInstanceOf(
        RefreshInvalidException,
      );
      expect(await service.isAccessTokenRevoked('user-1', 1)).toBe(true);
    });

    it('ignores caller-supplied iat/exp when signing', async () => {
      const token = await service.issueAccessToken({ ...payload, iat: 1, exp: 2 });
      const decoded = new JwtService({}).decode(token) as { iat: number; exp: number };
      expect(decoded.iat).toBeGreaterThan(1_000_000);
      expect(decoded.exp).toBeGreaterThan(decoded.iat);
    });
  });

  it('revoke removes only the presented session', async () => {
    const a = await service.issueTokenPair(payload);
    const b = await service.issueTokenPair(payload);
    await service.revoke(a.refreshToken);
    // b still rotates fine
    const rotated = await service.rotate(b.refreshToken, buildPayload);
    expect(rotated.accessToken).toBeDefined();
    // a is gone
    await expect(service.rotate(a.refreshToken, buildPayload)).rejects.toBeInstanceOf(
      RefreshInvalidException,
    );
  });
});
