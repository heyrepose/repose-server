import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { Request, Response } from 'express';
import type { AppConfig } from '../../config/configuration';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { AuthService } from './auth.service';
import { RefreshInvalidException } from './auth.errors';
import {
  ChangeEmailDto,
  ChangePasswordDto,
  ForgotPasswordDto,
  RequestPhoneChangeDto,
  ResetPasswordDto,
  VerifyEmailDto,
  VerifyPhoneChangeDto,
} from './dto/credentials.dto';
import { GoogleLoginDto } from './dto/google.dto';
import { LoginDto, RefreshDto } from './dto/login.dto';
import { OtpRequestDto, OtpVerifyDto } from './dto/otp.dto';
import { SignupDto } from './dto/signup.dto';
import {
  REFRESH_COOKIE,
  assertTrustedOrigin,
  clearCookieOptions,
  refreshCookieOptions,
} from './refresh-cookie.util';
import type { SessionClient } from './tokens.service';

const HOUR = 3_600_000;
const QUARTER_HOUR = 900_000;

@ApiTags('auth')
@Controller('auth')
export class AuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly config: ConfigService<AppConfig, true>,
  ) {}

  private get isProd(): boolean {
    return this.config.get('NODE_ENV', { infer: true }) === 'production';
  }

  private clientOf(req: Request): SessionClient {
    return { ip: req.ip, userAgent: req.headers['user-agent'] };
  }

  /**
   * Refresh-token transport (locked decision):
   * - Web: set an httpOnly cookie and OMIT the token from the JSON body (XSS can't read it).
   * - Mobile/other clients: also return it in the body for secure storage.
   * A client is treated as "web" when the request carries an Origin header.
   */
  private applyRefresh(
    req: Request,
    res: Response,
    refreshToken: string,
  ): { refreshToken?: string } {
    const ttl = this.config.get('JWT_REFRESH_TTL', { infer: true });
    res.cookie(REFRESH_COOKIE, refreshToken, refreshCookieOptions(req, ttl, this.isProd));
    return req.headers.origin ? {} : { refreshToken };
  }

  private cookieToken(req: Request): string | undefined {
    return (req.cookies as Record<string, string> | undefined)?.[REFRESH_COOKIE];
  }

  private allowedOrigins(): string[] {
    return this.config
      .get('CORS_ORIGINS', { infer: true })
      .split(',')
      .map((o) => o.trim())
      .filter(Boolean);
  }

  /** Cookie wins over body; a cookie-driven request must come from one of our own origins. */
  private readRefresh(req: Request, bodyToken?: string): string | undefined {
    const cookie = this.cookieToken(req);
    if (cookie) {
      assertTrustedOrigin(req, this.allowedOrigins());
      return cookie;
    }
    return bodyToken;
  }

  // ───────────────────────────── Sign up / OTP ─────────────────────────────

  @Public()
  @Throttle({ default: { limit: 10, ttl: HOUR } })
  @Post('signup')
  async signup(@Body() dto: SignupDto) {
    return this.auth.signup(dto);
  }

  @Public()
  @Throttle({ default: { limit: 5, ttl: HOUR } })
  @Post('otp/request')
  @HttpCode(200)
  async requestOtp(@Body() dto: OtpRequestDto) {
    const expiresInSeconds = await this.auth.requestOtp(dto.phone, dto.purpose);
    return { expiresInSeconds };
  }

  @Public()
  @Throttle({ default: { limit: 20, ttl: QUARTER_HOUR } })
  @Post('otp/verify')
  @HttpCode(200)
  async verifyOtp(
    @Body() dto: OtpVerifyDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.verifyOtp(
      dto.phone,
      dto.code,
      dto.purpose,
      this.clientOf(req),
    );
    const extra = this.applyRefresh(req, res, result.refreshToken);
    return { accessToken: result.accessToken, user: result.user, ...extra };
  }

  // ───────────────────────────── Login / session ─────────────────────────────

  @Public()
  @Throttle({ default: { limit: 10, ttl: QUARTER_HOUR } })
  @Post('login')
  @HttpCode(200)
  async login(
    @Body() dto: LoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.login(dto.identifier, dto.password, this.clientOf(req));
    const extra = this.applyRefresh(req, res, result.refreshToken);
    return { accessToken: result.accessToken, user: result.user, ...extra };
  }

  @Public()
  @Throttle({ default: { limit: 20, ttl: QUARTER_HOUR } })
  @Post('google')
  @HttpCode(200)
  async google(
    @Body() dto: GoogleLoginDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.auth.loginWithGoogle(dto.credential, this.clientOf(req));
    const extra = this.applyRefresh(req, res, result.refreshToken);
    return { accessToken: result.accessToken, user: result.user, ...extra };
  }

  @Public()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('refresh')
  @HttpCode(200)
  async refresh(
    @Body() dto: RefreshDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const presented = this.readRefresh(req, dto.refreshToken);
    if (!presented) throw new RefreshInvalidException();
    const pair = await this.auth.refresh(presented, this.clientOf(req));
    const extra = this.applyRefresh(req, res, pair.refreshToken);
    return { accessToken: pair.accessToken, ...extra };
  }

  /**
   * Public on purpose: an expired access token must not stop a user from logging out.
   * Revocation requires the refresh token's secret, so this can't sign out someone else.
   */
  @Public()
  @Post('logout')
  @HttpCode(204)
  async logout(
    @Body() dto: RefreshDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.auth.logout(this.readRefresh(req, dto?.refreshToken));
    res.clearCookie(REFRESH_COOKIE, clearCookieOptions(req, this.isProd));
  }

  @ApiBearerAuth()
  @Post('logout-all')
  @HttpCode(204)
  async logoutAll(
    @CurrentUser('id') userId: string,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    await this.auth.logoutAll(userId);
    res.clearCookie(REFRESH_COOKIE, clearCookieOptions(req, this.isProd));
  }

  @ApiBearerAuth()
  @Get('sessions')
  async sessions(@CurrentUser('id') userId: string, @Req() req: Request) {
    return this.auth.listSessions(userId, this.cookieToken(req));
  }

  @ApiBearerAuth()
  @Delete('sessions/:id')
  @HttpCode(204)
  async revokeSession(
    @CurrentUser('id') userId: string,
    @Param('id', ParseUUIDPipe) sessionId: string,
  ) {
    await this.auth.revokeSession(userId, sessionId);
  }

  // ───────────────────────────── Passwords ─────────────────────────────

  @Public()
  @Throttle({ default: { limit: 5, ttl: HOUR } })
  @Post('password/forgot')
  @HttpCode(200)
  async forgotPassword(@Body() dto: ForgotPasswordDto) {
    await this.auth.forgotPassword(dto.identifier);
    // Same response whether or not the account exists.
    return { sent: true };
  }

  @Public()
  @Throttle({ default: { limit: 10, ttl: HOUR } })
  @Post('password/reset')
  @HttpCode(204)
  async resetPassword(@Body() dto: ResetPasswordDto) {
    await this.auth.resetPassword(dto);
  }

  @ApiBearerAuth()
  @Throttle({ default: { limit: 10, ttl: HOUR } })
  @Post('password/change')
  @HttpCode(200)
  async changePassword(
    @CurrentUser('id') userId: string,
    @Body() dto: ChangePasswordDto,
    @Req() req: Request,
    @Res({ passthrough: true }) res: Response,
  ) {
    const pair = await this.auth.changePassword(
      userId,
      dto.currentPassword,
      dto.newPassword,
      this.clientOf(req),
    );
    const extra = this.applyRefresh(req, res, pair.refreshToken);
    // Every other session was ended; this one continues with fresh tokens.
    return { accessToken: pair.accessToken, ...extra };
  }

  // ───────────────────────────── Email ─────────────────────────────

  @ApiBearerAuth()
  @Throttle({ default: { limit: 5, ttl: HOUR } })
  @Post('email/verify/request')
  @HttpCode(204)
  async requestEmailVerification(@CurrentUser('id') userId: string) {
    await this.auth.requestEmailVerification(userId);
  }

  @Public()
  @Throttle({ default: { limit: 20, ttl: HOUR } })
  @Post('email/verify')
  @HttpCode(200)
  async verifyEmail(@Body() dto: VerifyEmailDto) {
    return this.auth.verifyEmail(dto.token);
  }

  @ApiBearerAuth()
  @Throttle({ default: { limit: 5, ttl: HOUR } })
  @Post('email/change')
  @HttpCode(204)
  async changeEmail(@CurrentUser('id') userId: string, @Body() dto: ChangeEmailDto) {
    await this.auth.requestEmailChange(userId, dto.email, dto.currentPassword);
  }

  // ───────────────────────────── Phone ─────────────────────────────

  @ApiBearerAuth()
  @Throttle({ default: { limit: 5, ttl: HOUR } })
  @Post('phone/change/request')
  @HttpCode(200)
  async requestPhoneChange(
    @CurrentUser('id') userId: string,
    @Body() dto: RequestPhoneChangeDto,
  ) {
    const expiresInSeconds = await this.auth.requestPhoneChange(userId, dto.phone);
    return { expiresInSeconds };
  }

  @ApiBearerAuth()
  @Throttle({ default: { limit: 10, ttl: QUARTER_HOUR } })
  @Post('phone/change/verify')
  @HttpCode(200)
  async verifyPhoneChange(
    @CurrentUser('id') userId: string,
    @Body() dto: VerifyPhoneChangeDto,
  ) {
    return this.auth.verifyPhoneChange(userId, dto.phone, dto.code);
  }
}
