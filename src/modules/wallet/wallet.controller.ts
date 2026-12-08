import { Throttle } from '@nestjs/throttler';
import { Body, Controller, Get, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { WithdrawDto } from './dto/wallet.dto';
import { WalletService } from './wallet.service';

@ApiTags('wallet')
@ApiBearerAuth()
@Controller('wallet')
export class WalletController {
  constructor(private readonly wallet: WalletService) {}

  @Get()
  getWallet(@CurrentUser('id') userId: string) {
    return this.wallet.getWallet(userId);
  }

  @Throttle({ default: { limit: 10, ttl: 3_600_000 } })
  @Post('onboard')
  onboard(@CurrentUser('id') userId: string) {
    return this.wallet.startOnboarding(userId);
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post('withdraw')
  withdraw(@CurrentUser('id') userId: string, @Body() dto: WithdrawDto) {
    return this.wallet.withdraw(userId, dto.amountAed);
  }
}
