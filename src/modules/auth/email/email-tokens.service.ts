import { Injectable } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { RedisService } from '../../../redis/redis.service';

export type EmailTokenKind = 'VERIFY_EMAIL' | 'CHANGE_EMAIL' | 'RESET_PASSWORD';

export interface EmailTokenPayload {
  kind: EmailTokenKind;
  userId: string;
  /** The address the token was sent to (the new address for CHANGE_EMAIL). */
  email: string;
}

const TTL_SECONDS: Record<EmailTokenKind, number> = {
  VERIFY_EMAIL: 60 * 60 * 24,
  CHANGE_EMAIL: 60 * 60 * 24,
  RESET_PASSWORD: 60 * 30,
};

/**
 * Single-use, hashed-at-rest tokens for email links. Stored in Redis with a TTL so
 * no schema is needed; consuming a token deletes it atomically.
 */
@Injectable()
export class EmailTokensService {
  constructor(private readonly redis: RedisService) {}

  private key(token: string): string {
    return `emailtok:${createHash('sha256').update(token).digest('hex')}`;
  }

  async issue(payload: EmailTokenPayload): Promise<string> {
    const token = randomBytes(32).toString('base64url');
    await this.redis.set(this.key(token), JSON.stringify(payload), TTL_SECONDS[payload.kind]);
    return token;
  }

  /** Returns the payload if the token is valid and of one of the expected kinds; always consumes it. */
  async consume(
    token: string,
    allowed: EmailTokenKind[],
  ): Promise<EmailTokenPayload | null> {
    if (!token || token.length > 200) return null;
    const raw = await this.redis.getdel(this.key(token));
    if (!raw) return null;
    try {
      const payload = JSON.parse(raw) as EmailTokenPayload;
      return allowed.includes(payload.kind) ? payload : null;
    } catch {
      return null;
    }
  }
}
