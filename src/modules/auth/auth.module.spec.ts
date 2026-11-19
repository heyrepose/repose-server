import { Global, Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { EventEmitterModule } from '@nestjs/event-emitter';
import { Test } from '@nestjs/testing';
import { validateEnv } from '../../config/configuration';
import { PrismaService } from '../../prisma/prisma.service';
import { RedisService } from '../../redis/redis.service';
import { AdminModule } from '../admin/admin.module';
import { AdminService } from '../admin/admin.service';
import { AuthModule } from './auth.module';
import { AuthService } from './auth.service';
import { ConsoleEmailDelivery } from './email/console-email-delivery';
import { EMAIL_DELIVERY } from './email/email-delivery.interface';
import { EmailTokensService } from './email/email-tokens.service';
import { OtpService } from './otp/otp.service';
import { JwtStrategy } from './strategies/jwt.strategy';
import { TokensService } from './tokens.service';

/** Prisma/Redis are global in the real app; stub them so only the auth wiring is exercised. */
@Global()
@Module({
  providers: [
    { provide: PrismaService, useValue: {} },
    { provide: RedisService, useValue: {} },
  ],
  exports: [PrismaService, RedisService],
})
class StubInfraModule {}

describe('Auth/Admin module wiring (DI)', () => {
  it('resolves every provider the auth flows depend on', async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [
        ConfigModule.forRoot({
          isGlobal: true,
          ignoreEnvFile: true,
          load: [() => validateEnv({ DATABASE_URL: 'postgresql://u:p@localhost:5432/db' })],
        }),
        EventEmitterModule.forRoot(),
        StubInfraModule,
        AuthModule,
        AdminModule,
      ],
    }).compile();

    expect(moduleRef.get(AuthService)).toBeInstanceOf(AuthService);
    expect(moduleRef.get(TokensService)).toBeInstanceOf(TokensService);
    expect(moduleRef.get(OtpService)).toBeInstanceOf(OtpService);
    expect(moduleRef.get(EmailTokensService)).toBeInstanceOf(EmailTokensService);
    expect(moduleRef.get(JwtStrategy)).toBeInstanceOf(JwtStrategy);
    expect(moduleRef.get(EMAIL_DELIVERY)).toBeInstanceOf(ConsoleEmailDelivery);
    // Admin must share the same TokensService instance so bans can end sessions.
    expect(moduleRef.get(AdminService)).toBeInstanceOf(AdminService);

    await moduleRef.close();
  });
});
