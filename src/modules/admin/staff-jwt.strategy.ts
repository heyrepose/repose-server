import { Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { StaffStatus } from '@prisma/client';
import { ExtractJwt, Strategy } from 'passport-jwt';
import type { AppConfig } from '../../config/configuration';
import { PrismaService } from '../../prisma/prisma.service';
import type { JwtPayload } from '../auth/strategies/jwt.strategy';
import { TokensService } from '../auth/tokens.service';
import { effectivePermissions, StaffPrincipal } from './admin.permissions';

@Injectable()
export class StaffJwtStrategy extends PassportStrategy(Strategy, 'staff-jwt') {
  constructor(
    config: ConfigService<AppConfig, true>,
    private readonly prisma: PrismaService,
    private readonly tokens: TokensService,
  ) {
    const pub = config.get('JWT_ACCESS_PUBLIC_KEY', { infer: true });
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      ignoreExpiration: false,
      secretOrKey: pub
        ? pub.replace(/\\n/g, '\n')
        : config.get('JWT_ACCESS_SECRET', { infer: true }),
      algorithms: pub ? ['RS256'] : ['HS256'],
    });
  }

  /** Reads the role on every request, so access changes apply immediately. */
  async validate(payload: JwtPayload): Promise<StaffPrincipal> {
    if (!payload?.sub || payload.typ !== 'staff') {
      throw new UnauthorizedException();
    }
    if (await this.tokens.isAccessTokenRevoked(payload.sub, payload.iat)) {
      throw new UnauthorizedException();
    }
    const staff = await this.prisma.staff.findUnique({
      where: { id: payload.sub },
      include: { role: true },
    });
    if (!staff || staff.status !== StaffStatus.ACTIVE) {
      throw new UnauthorizedException();
    }
    return {
      id: staff.id,
      fullName: staff.fullName,
      email: staff.email,
      roleName: staff.role.name,
      isSuperAdmin: staff.role.isSystem,
      permissions: effectivePermissions(staff.role),
      mustChangePassword: staff.mustChangePassword,
    };
  }
}
