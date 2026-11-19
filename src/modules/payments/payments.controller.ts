import {
  BadRequestException,
  Body,
  Controller,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Req,
} from '@nestjs/common';
import { ApiBearerAuth, ApiTags } from '@nestjs/swagger';
import { SkipThrottle, Throttle } from '@nestjs/throttler';
import { Request } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { CreateCheckoutDto } from './dto/payments.dto';
import { PaymentsService } from './payments.service';

@ApiTags('payments')
@Controller()
export class PaymentsController {
  constructor(private readonly payments: PaymentsService) {}

  /** (Re)starts hosted Checkout for the caller's own PENDING_PAYMENT order. */
  @ApiBearerAuth()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('payments/checkout')
  @HttpCode(200)
  startCheckout(@CurrentUser('id') userId: string, @Body() dto: CreateCheckoutDto) {
    return this.payments.startCheckout(userId, dto.orderId);
  }

  /** Asks Stripe (server-side) whether the order's Checkout Session was paid, and applies it. */
  @ApiBearerAuth()
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  @Post('payments/orders/:orderId/sync')
  @HttpCode(200)
  syncOrder(
    @CurrentUser('id') userId: string,
    @Param('orderId', ParseUUIDPipe) orderId: string,
  ) {
    return this.payments.syncOrder(userId, orderId);
  }

  /**
   * Called by Stripe, not by a user: public, un-throttled, and authenticated solely by the
   * signature over the raw body. This is the authoritative "payment succeeded" signal.
   */
  @Public()
  @SkipThrottle()
  @Post('webhooks/stripe')
  @HttpCode(200)
  handleStripeWebhook(
    @Req() req: Request & { rawBody?: Buffer },
    @Headers('stripe-signature') signature?: string,
  ) {
    // The signature covers the exact bytes Stripe sent; a re-serialised body can never verify.
    if (!req.rawBody) throw new BadRequestException('Missing raw request body');
    return this.payments.handleWebhook(req.rawBody, signature);
  }
}
