import { Inject, Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { OtpPurpose } from '@prisma/client';
import * as bcrypt from 'bcrypt';
import { randomInt } from 'crypto';
import { PrismaService } from '../../../prisma/prisma.service';
import { RedisService } from '../../../redis/redis.service';
import type { AppConfig } from '../../../config/configuration';
import {
  OtpExpiredException,
  OtpInvalidException,
  OtpRateLimitedException,
  OtpTooManyAttemptsException,
} from '../auth.errors';
import { OTP_DELIVERY, OtpDeliveryProvider } from './otp-delivery.interface';

const MAX_CODES_PER_DAY = 10;

@Injectable()
export class OtpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly config: ConfigService<AppConfig, true>,
    @Inject(OTP_DELIVERY) private readonly delivery: OtpDeliveryProvider,
  ) {}

  /** Generates, stores (hashed), and delivers an OTP. Rate-limited 1/60s per phone. */
  async request(phone: string, purpose: OtpPurpose): Promise<number> {
    const rlKey = `otp:req:${phone}`;
    const existing = await this.redis.get(rlKey);
    if (existing) throw new OtpRateLimitedException();
    await this.redis.set(rlKey, '1', 60);

    // Whatever the IP: stops slow guessing and running up an SMS bill on one number.
    const dayKey = `otp:day:${phone}`;
    const today = await this.redis.incr(dayKey);
    if (today === 1) await this.redis.expire(dayKey, 24 * 60 * 60);
    if (today > MAX_CODES_PER_DAY) throw new OtpRateLimitedException();

    const ttl = this.config.get('OTP_TTL_SECONDS', { infer: true });
    const code = randomInt(0, 1_000_000).toString().padStart(6, '0');
    const codeHash = await bcrypt.hash(code, 10);

    await this.prisma.otpVerification.create({
      data: {
        phone,
        purpose,
        codeHash,
        expiresAt: new Date(Date.now() + ttl * 1000),
      },
    });

    await this.delivery.sendOtp(phone, code, purpose);
    return ttl;
  }

  /** Verifies the latest unconsumed OTP for a phone+purpose. Throws on any failure. */
  async verify(phone: string, code: string, purpose: OtpPurpose): Promise<void> {
    const otp = await this.prisma.otpVerification.findFirst({
      where: { phone, purpose, consumedAt: null },
      orderBy: { createdAt: 'desc' },
    });
    if (!otp) throw new OtpInvalidException();

    if (otp.expiresAt.getTime() < Date.now()) throw new OtpExpiredException();

    const maxAttempts = this.config.get('OTP_MAX_ATTEMPTS', { infer: true });
    // Count the try before checking it, so parallel guesses cannot share one.
    const counted = await this.prisma.otpVerification.updateMany({
      where: { id: otp.id, consumedAt: null, attempts: { lt: maxAttempts } },
      data: { attempts: { increment: 1 } },
    });
    if (counted.count === 0) throw new OtpTooManyAttemptsException();

    if (!(await bcrypt.compare(code, otp.codeHash))) throw new OtpInvalidException();

    const consumed = await this.prisma.otpVerification.updateMany({
      where: { id: otp.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    if (consumed.count === 0) throw new OtpInvalidException();
  }
}
