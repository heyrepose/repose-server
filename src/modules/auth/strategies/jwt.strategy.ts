import { Injectable, Logger, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { AppConfig } from '../../../config/configuration';
import { TokensService } from '../tokens.service';

export interface JwtPayload {
  sub: string;
  role: string;
  /** `staff` marks an employee's token; shop tokens have no type. */
  typ?: 'staff';
  email?: string | null;
  phone?: string | null;
  /** Set by the JWT library on issue/verify. */
  iat?: number;
  exp?: number;
}

function resolveVerifyKey(config: ConfigService<AppConfig, true>): string {
  const pub = config.get('JWT_ACCESS_PUBLIC_KEY', { infer: true });
  if (pub) return pub.replace(/\\n/g, '\n');
  return config.get('JWT_ACCESS_SECRET', { infer: true });
}

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  private readonly logger = new Logger(JwtStrategy.name);

  constructor(
    config: ConfigService<AppConfig, true>,
    private readonly tokens: TokensService,
  ) {
    const pub = config.get('JWT_ACCESS_PUBLIC_KEY', { infer: true });
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: resolveVerifyKey(config),
      algorithms: pub ? ['RS256'] : ['HS256'],
    });
  }

  async validate(payload: JwtPayload) {
    if (!payload?.sub || payload.typ) throw new UnauthorizedException();

    // Bans, password changes, logout-everywhere and account deletion invalidate
    // outstanding access tokens immediately instead of waiting for them to expire.
    // Fail open on a Redis outage: tokens are short-lived and refresh needs Redis anyway.
    try {
      if (await this.tokens.isAccessTokenRevoked(payload.sub, payload.iat)) {
        throw new UnauthorizedException();
      }
    } catch (e) {
      if (e instanceof UnauthorizedException) throw e;
      this.logger.warn(`Access-token revocation check skipped: ${(e as Error).message}`);
    }

    return {
      id: payload.sub,
      role: payload.role,
      email: payload.email,
      phone: payload.phone,
    };
  }
}
