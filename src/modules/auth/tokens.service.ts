import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { JwtService } from '@nestjs/jwt';
import { createHash, randomBytes } from 'crypto';
import { v4 as uuidv4 } from 'uuid';
import { RedisService } from '../../redis/redis.service';
import type { AppConfig } from '../../config/configuration';
import { RefreshInvalidException } from './auth.errors';
import { AuthEvents } from './auth.events';
import type { JwtPayload } from './strategies/jwt.strategy';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
}

/** Client details captured when a session is created / rotated (shown in the sessions list). */
export interface SessionClient {
  ip?: string;
  userAgent?: string;
}

interface StoredSessionMeta extends SessionClient {
  createdAt: string;
  lastUsedAt: string;
}

export interface SessionInfo extends StoredSessionMeta {
  /** Opaque session id (the refresh token id — useless without the secret part). */
  id: string;
  current: boolean;
}

/**
 * Access tokens: short-lived JWT (RS256 if keys configured, else HS256 dev secret).
 * Refresh tokens: opaque `${userId}.${tokenId}.${secret}`, only the SHA-256 hash is
 * stored in Redis. Rotation is one-time-use; presenting an unknown token for a user
 * who has (or had) sessions is treated as reuse and revokes the whole chain.
 *
 * Access tokens can't be recalled individually, so `invalidateAccessTokens` writes a
 * per-user "not before" marker that JwtStrategy checks — used for bans, password
 * changes, logout-everywhere and account deletion.
 */
@Injectable()
export class TokensService {
  constructor(
    private readonly jwt: JwtService,
    private readonly redis: RedisService,
    private readonly config: ConfigService<AppConfig, true>,
    private readonly events: EventEmitter2,
  ) {}

  private accessSignOptions() {
    const priv = this.config.get('JWT_ACCESS_PRIVATE_KEY', { infer: true });
    const ttl = this.config.get('JWT_ACCESS_TTL', { infer: true });
    if (priv) {
      return {
        algorithm: 'RS256' as const,
        privateKey: priv.replace(/\\n/g, '\n'),
        expiresIn: ttl,
      };
    }
    return {
      algorithm: 'HS256' as const,
      secret: this.config.get('JWT_ACCESS_SECRET', { infer: true }),
      expiresIn: ttl,
    };
  }

  async issueAccessToken(payload: JwtPayload): Promise<string> {
    // iat/exp are managed by the JWT library; never trust caller-provided ones.
    const { iat: _iat, exp: _exp, ...claims } = payload;
    return this.jwt.signAsync(claims, this.accessSignOptions());
  }

  private refreshKey(userId: string, tokenId: string): string {
    return `refresh:${userId}:${tokenId}`;
  }

  private metaKey(userId: string, tokenId: string): string {
    return `refresh:meta:${userId}:${tokenId}`;
  }

  private userSessionsKey(userId: string): string {
    return `refresh:sessions:${userId}`;
  }

  private minIatKey(userId: string): string {
    return `auth:min-iat:${userId}`;
  }

  private hash(token: string): string {
    return createHash('sha256').update(token).digest('hex');
  }

  async issueTokenPair(payload: JwtPayload, client?: SessionClient): Promise<TokenPair> {
    const accessToken = await this.issueAccessToken(payload);
    const refreshToken = await this.createRefreshToken(payload.sub, client);
    return { accessToken, refreshToken };
  }

  private async createRefreshToken(
    userId: string,
    client?: SessionClient,
    createdAt?: string,
  ): Promise<string> {
    const tokenId = uuidv4();
    const secret = randomBytes(32).toString('hex');
    const token = `${userId}.${tokenId}.${secret}`;
    const ttl = this.config.get('JWT_REFRESH_TTL', { infer: true });
    const now = new Date().toISOString();
    const meta: StoredSessionMeta = {
      createdAt: createdAt ?? now,
      lastUsedAt: now,
      ip: client?.ip,
      userAgent: client?.userAgent?.slice(0, 300),
    };
    await this.redis.set(this.refreshKey(userId, tokenId), this.hash(token), ttl);
    await this.redis.set(this.metaKey(userId, tokenId), JSON.stringify(meta), ttl);
    await this.redis.sadd(this.userSessionsKey(userId), tokenId);
    return token;
  }

  /** Rotates a refresh token, returning a fresh pair. Detects reuse. */
  async rotate(
    presented: string,
    buildPayload: (userId: string) => Promise<JwtPayload>,
    client?: SessionClient,
  ): Promise<TokenPair> {
    const parts = presented.split('.');
    if (parts.length !== 3) throw new RefreshInvalidException();
    const [userId, tokenId] = parts;

    const stored = await this.redis.get(this.refreshKey(userId, tokenId));
    if (!stored) {
      // Unknown token for a user with existing sessions => reuse => revoke all.
      const sessions = await this.redis.smembers(this.userSessionsKey(userId));
      if (sessions.length > 0) await this.revokeAll(userId);
      throw new RefreshInvalidException();
    }
    if (stored !== this.hash(presented)) {
      await this.revokeAll(userId);
      throw new RefreshInvalidException();
    }

    const previous = await this.readMeta(userId, tokenId);

    // One-time use: delete the presented token before issuing a new one.
    await this.dropSession(userId, tokenId);

    const payload = await buildPayload(userId);
    const accessToken = await this.issueAccessToken(payload);
    const refreshToken = await this.createRefreshToken(
      userId,
      { ip: client?.ip ?? previous?.ip, userAgent: client?.userAgent ?? previous?.userAgent },
      previous?.createdAt,
    );
    return { accessToken, refreshToken };
  }

  private async dropSession(userId: string, tokenId: string): Promise<void> {
    await this.redis.del(this.refreshKey(userId, tokenId), this.metaKey(userId, tokenId));
    await this.redis.srem(this.userSessionsKey(userId), tokenId);
  }

  private async readMeta(userId: string, tokenId: string): Promise<StoredSessionMeta | null> {
    const raw = await this.redis.get(this.metaKey(userId, tokenId));
    if (!raw) return null;
    try {
      return JSON.parse(raw) as StoredSessionMeta;
    } catch {
      return null;
    }
  }

  async revoke(presented: string): Promise<void> {
    const parts = presented.split('.');
    if (parts.length !== 3) return;
    const [userId, tokenId] = parts;
    // Only revoke when the secret matches, so a guessed id can't log someone out.
    const stored = await this.redis.get(this.refreshKey(userId, tokenId));
    if (!stored || stored !== this.hash(presented)) return;
    await this.dropSession(userId, tokenId);
  }

  async revokeAll(userId: string): Promise<void> {
    const sessions = await this.redis.smembers(this.userSessionsKey(userId));
    const keys = sessions.flatMap((tid) => [
      this.refreshKey(userId, tid),
      this.metaKey(userId, tid),
    ]);
    if (keys.length) await this.redis.del(...keys);
    await this.redis.del(this.userSessionsKey(userId));
  }

  /** Lists a user's live sessions; `currentRefreshToken` marks the caller's own. */
  async listSessions(userId: string, currentRefreshToken?: string): Promise<SessionInfo[]> {
    const currentId = currentRefreshToken?.split('.')[1];
    const ids = await this.redis.smembers(this.userSessionsKey(userId));
    const sessions: SessionInfo[] = [];
    for (const id of ids) {
      const alive = await this.redis.get(this.refreshKey(userId, id));
      if (!alive) {
        await this.redis.srem(this.userSessionsKey(userId), id); // expired — prune
        continue;
      }
      const meta = await this.readMeta(userId, id);
      if (!meta) continue;
      sessions.push({ id, current: id === currentId, ...meta });
    }
    return sessions.sort((a, b) => b.lastUsedAt.localeCompare(a.lastUsedAt));
  }

  /** Revokes one session by id. Returns false if it didn't exist. */
  async revokeSession(userId: string, sessionId: string): Promise<boolean> {
    const alive = await this.redis.get(this.refreshKey(userId, sessionId));
    if (!alive) return false;
    await this.dropSession(userId, sessionId);
    return true;
  }

  /** Makes every access token issued before now fail validation (ban, password change, …). */
  async invalidateAccessTokens(userId: string): Promise<void> {
    const ttl = this.config.get('JWT_ACCESS_TTL', { infer: true }) + 60;
    await this.redis.set(this.minIatKey(userId), String(Math.floor(Date.now() / 1000)), ttl);
    // Open WebSockets are closed too (see ChatGateway).
    this.events.emit(AuthEvents.AccessRevoked, { userId });
  }

  /** True if an access token with this `iat` was issued before the user's last invalidation. */
  async isAccessTokenRevoked(userId: string, iat: number | undefined): Promise<boolean> {
    const raw = await this.redis.get(this.minIatKey(userId));
    if (!raw) return false;
    const minIat = Number(raw);
    if (!Number.isFinite(minIat)) return false;
    return (iat ?? 0) < minIat;
  }

  /** Ends every session and kills outstanding access tokens. */
  async endAllSessions(userId: string): Promise<void> {
    await this.revokeAll(userId);
    await this.invalidateAccessTokens(userId);
  }
}
