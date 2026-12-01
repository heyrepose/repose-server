import {
  Body,
  Controller,
  HttpCode,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import type { AppConfig } from '../../config/configuration';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { RefreshInvalidException } from '../auth/auth.errors';
import {
  assertTrustedOrigin,
  clearCookieOptions,
  refreshCookieOptions,
} from '../auth/refresh-cookie.util';
import { StaffChangePasswordDto, StaffLoginDto } from './dto/staff.dto';
import { OwnAccount, StaffOnly } from './permission.guard';
import { StaffAuthService } from './staff-auth.service';

export const STAFF_REFRESH_COOKIE = 'repose_staff_rt';
/** Sent only to the staff sign-in endpoints. */
const STAFF_COOKIE_PATH = '/api/v1/admin/auth';
const QUARTER_HOUR = 15 * 60_000;

abstract class StaffCookies {
  constructor(protected readonly config: ConfigService<AppConfig, true>) {}

  private get isProd() {
    return this.config.get('NODE_ENV', { infer: true }) === 'production';
  }

  protected client(req: Request) {
    return { ip: req.ip, userAgent: req.headers['user-agent'] };
  }

  /** The refresh token only ever travels as an httpOnly cookie. */
  protected respond<T extends { refreshToken: string }>(
    req: Request,
    res: Response,
    { refreshToken, ...body }: T,
  ) {
    const ttl = this.config.get('JWT_REFRESH_TTL', { infer: true });
    res.cookie(STAFF_REFRESH_COOKIE, refreshToken, {
      ...refreshCookieOptions(req, ttl, this.isProd),
      path: STAFF_COOKIE_PATH,
    });
    return body;
  }

  protected clear(req: Request, res: Response) {
    res.clearCookie(STAFF_REFRESH_COOKIE, {
      ...clearCookieOptions(req, this.isProd),
      path: STAFF_COOKIE_PATH,
    });
  }

  protected presented(req: Request): string | undefined {
    assertTrustedOrigin(
      req,
      this.config
        .get('CORS_ORIGINS', { infer: true })
        .split(',')
        .map((o) => o.trim())
        .filter(Boolean),
    );
    return (req.cookies as Record<string, string> | undefined)?.[
      STAFF_REFRESH_COOKIE
    ];
  }
}

@ApiTags('admin auth')
@Controller('admin/auth')
export class StaffAuthController extends StaffCookies {
  constructor(
    config: ConfigService<AppConfig, true>,
    private readonly auth: StaffAuthService,
  ) {
    super(config);
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: QUARTER_HOUR } })
  @Post('login')
  @HttpCode(200)
  async login(
    @Body() dto: StaffLoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.login(
      dto.email,
      dto.password,
      this.client(req),
    );
    return this.respond(req, res, result);
  }

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('refresh')
  @HttpCode(200)
  async refresh(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token = this.presented(req);
    if (!token) throw new RefreshInvalidException();
    return this.respond(
      req,
      res,
      await this.auth.refresh(token, this.client(req)),
    );
  }

  @Public()
  @Post('logout')
  @HttpCode(204)
  async logout(
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const token = this.presented(req);
    if (token) await this.auth.logout(token);
    this.clear(req, res);
  }
}

@ApiTags('admin auth')
@StaffOnly()
@Controller('admin/auth')
export class StaffPasswordController extends StaffCookies {
  constructor(
    config: ConfigService<AppConfig, true>,
    private readonly auth: StaffAuthService,
  ) {
    super(config);
  }

  @OwnAccount()
  @Throttle({ default: { limit: 10, ttl: QUARTER_HOUR } })
  @Post('change-password')
  @HttpCode(200)
  async changePassword(
    @CurrentUser('id') id: string,
    @Body() dto: StaffChangePasswordDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.changePassword(
      id,
      dto.currentPassword,
      dto.newPassword,
      this.client(req),
    );
    return this.respond(req, res, result);
  }
}
