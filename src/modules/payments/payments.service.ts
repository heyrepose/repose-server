import { forwardRef, Inject, Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { ListingStatus, OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import { Decimal } from '@prisma/client/runtime/library';
import type { AppConfig } from '../../config/configuration';
import { PrismaService } from '../../prisma/prisma.service';
import { CartService } from '../cart/cart.service';
import { NotificationsService } from '../notifications/notifications.service';
import { toFils } from '../orders/money.util';
import { OrderStateMachine } from '../orders/order-state-machine.service';
import { ListingEvents } from '../search/search.constants';
import { WalletService } from '../wallet/wallet.service';
import {
  CheckoutSessionState,
  PAYMENT_PROVIDER,
  PaymentProvider,
} from './payment-provider.interface';
import {
  PaymentAmountMismatchException,
  PaymentForbiddenException,
  PaymentNotFoundException,
  PaymentOrderNotPendingException,
} from './payments.errors';
import { toSessionState } from './stripe-payment.provider';

/** Thrown inside the fulfilment transaction to roll it back. */
class AlreadyApplied extends Error {}
class ListingGone extends Error {}

export interface CheckoutStart {
  url: string;
  expiresAt: string;
}

@Injectable()
export class PaymentsService {
  private readonly logger = new Logger(PaymentsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService<AppConfig, true>,
    @Inject(PAYMENT_PROVIDER) private readonly provider: PaymentProvider,
    @Inject(forwardRef(() => OrderStateMachine))
    private readonly stateMachine: OrderStateMachine,
    private readonly notifications: NotificationsService,
    @Inject(forwardRef(() => WalletService))
    private readonly wallet: WalletService,
    private readonly events: EventEmitter2,
    private readonly cart: CartService,
  ) {}

  private get webBase(): string {
    return this.config.get('WEB_BASE_URL', { infer: true }).replace(/\/$/, '');
  }

  // ───────────────────────────── Checkout ─────────────────────────────

  /**
   * Returns a Stripe-hosted Checkout URL for a PENDING_PAYMENT order. Amounts and names come
   * from the order's own items — never from the client. If a previous session for this order
   * is still open it is reused, so retries don't pile up sessions.
   */
  async startCheckout(userId: string, orderId: string): Promise<CheckoutStart> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: {
        payment: true,
        buyer: { select: { email: true } },
        items: {
          include: {
            listing: {
              select: {
                id: true,
                title: true,
                images: { orderBy: { sortOrder: 'asc' }, take: 1, select: { url: true } },
              },
            },
          },
        },
      },
    });
    if (!order) throw new PaymentNotFoundException();
    if (order.buyerId !== userId) throw new PaymentForbiddenException();
    if (order.status !== OrderStatus.PENDING_PAYMENT) {
      throw new PaymentOrderNotPendingException();
    }

    const previousSessionId = order.payment?.providerSessionId ?? null;
    if (previousSessionId) {
      const previous = await this.provider.retrieveCheckoutSession(previousSessionId);
      if (previous.status === 'open' && previous.url) {
        return {
          url: previous.url,
          expiresAt: (previous.expiresAt ?? new Date(Date.now() + 30 * 60_000)).toISOString(),
        };
      }
      if (previous.status === 'complete' && previous.paymentStatus === 'paid') {
        // Already paid; the webhook just hasn't landed yet. Apply it now and tell the caller.
        await this.applyPaidSession(previous);
        throw new PaymentOrderNotPendingException();
      }
    }

    const lineTotal = order.items.reduce((sum, i) => sum.plus(i.priceAed), new Decimal(0));
    if (toFils(lineTotal) !== toFils(order.totalAed)) throw new PaymentAmountMismatchException();

    // Stripe rejects a reused idempotency key if ANY parameter differs, and `expires_at` is
    // one. So expiry is pinned to the current minute and the minute is part of the key:
    // two requests in the same minute (double-click, crash-retry) get the same session;
    // a later request gets a fresh one. Expiry is 30–31 min out (Stripe's minimum is 30).
    const minute = Math.floor(Date.now() / 60_000);
    const session = await this.provider.createCheckoutSession({
      orderId,
      expiresAt: new Date((minute + 31) * 60_000),
      customerEmail: order.buyer.email,
      items: order.items.map((i) => ({
        name: i.listing.title?.trim() || 'Repose item',
        amountAed: i.priceAed,
        imageUrl: i.listing.images[0]?.url ?? null,
      })),
      successUrl: `${this.webBase}/checkout/confirmation?orderId=${orderId}`,
      cancelUrl: `${this.webBase}/checkout?listingId=${order.items[0].listing.id}&canceled=1`,
      idempotencyKey: previousSessionId
        ? `order_${orderId}_after_${previousSessionId}_${minute}`
        : `order_${orderId}_${minute}`,
    });

    await this.prisma.payment.upsert({
      where: { orderId },
      create: {
        orderId,
        provider: 'stripe',
        providerSessionId: session.sessionId,
        amountAed: order.totalAed,
        status: PaymentStatus.REQUIRES_ACTION,
      },
      update: {
        providerSessionId: session.sessionId,
        status: PaymentStatus.REQUIRES_ACTION,
        failureReason: null,
      },
    });

    return { url: session.url, expiresAt: session.expiresAt.toISOString() };
  }

  /** Cancels a still-unpaid order and kills its Checkout Session. Safe to call repeatedly. */
  async abandonOrder(orderId: string, reason: string): Promise<void> {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { payment: true },
    });
    if (!order || order.status !== OrderStatus.PENDING_PAYMENT) return;

    if (order.payment?.providerSessionId) {
      try {
        await this.provider.expireCheckoutSession(order.payment.providerSessionId);
      } catch (e) {
        this.logger.warn(`Could not expire session for order ${orderId}: ${(e as Error).message}`);
      }
    }
    if (order.payment && order.payment.status === PaymentStatus.REQUIRES_ACTION) {
      await this.prisma.payment.update({
        where: { id: order.payment.id },
        data: { status: PaymentStatus.FAILED, failureReason: reason },
      });
    }
    try {
      await this.stateMachine.transition(orderId, OrderStatus.CANCELLED, null, reason);
    } catch (e) {
      this.logger.warn(`Could not cancel order ${orderId}: ${(e as Error).message}`);
    }
  }

  /**
   * A buyer who backs out of Checkout and starts again would otherwise leave several
   * unpaid orders for the same listing — any of which could still be paid later.
   */
  async abandonPendingOrders(buyerId: string, listingIds: string[]): Promise<void> {
    const stale = await this.prisma.order.findMany({
      where: {
        buyerId,
        status: OrderStatus.PENDING_PAYMENT,
        items: { some: { listingId: { in: listingIds } } },
      },
      select: { id: true },
    });
    for (const { id } of stale) {
      await this.abandonOrder(id, 'Superseded by a new checkout');
    }
  }

  /**
   * Reconciles an order with Stripe by asking Stripe (server-to-server, with the secret key)
   * — the same trusted source as the webhook, used when the webhook is delayed or not yet
   * forwarded in local dev. It never trusts anything the browser says.
   */
  async syncOrder(userId: string, orderId: string) {
    const order = await this.prisma.order.findUnique({
      where: { id: orderId },
      include: { payment: true },
    });
    if (!order) throw new PaymentNotFoundException();
    if (order.buyerId !== userId) throw new PaymentForbiddenException();

    if (order.status === OrderStatus.PENDING_PAYMENT && order.payment?.providerSessionId) {
      const session = await this.provider.retrieveCheckoutSession(order.payment.providerSessionId);
      if (session.status === 'complete' && session.paymentStatus === 'paid') {
        await this.applyPaidSession(session);
      } else if (session.status === 'expired') {
        await this.onSessionExpired(session);
      }
    }

    const refreshed = await this.prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { payment: true },
    });
    return {
      orderId: refreshed.id,
      status: refreshed.status,
      paymentStatus: refreshed.payment?.status ?? null,
    };
  }

  // ───────────────────────────── Connect / payouts ─────────────────────────────

  createConnectOnboardingLink(
    input: Parameters<PaymentProvider['createConnectOnboardingLink']>[0],
  ) {
    return this.provider.createConnectOnboardingLink(input);
  }

  createPayout(input: Parameters<PaymentProvider['createPayout']>[0]) {
    return this.provider.createPayout(input);
  }

  findPayout(reference: string) {
    return this.provider.findPayout(reference);
  }

  refund(paymentIntentId: string, idempotencyKey: string) {
    return this.provider.refundPaymentIntent(paymentIntentId, idempotencyKey);
  }

  // ───────────────────────────── Webhook ─────────────────────────────

  async handleWebhook(
    rawBody: Buffer | string,
    signature: string | undefined,
  ): Promise<{ received: true }> {
    const event = this.provider.constructWebhookEvent(rawBody, signature);

    try {
      await this.prisma.webhookEvent.create({
        data: { provider: 'stripe', eventId: event.id, type: event.type },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        this.logger.debug(`Duplicate webhook ${event.id} ignored`);
        return { received: true };
      }
      throw err;
    }

    try {
      await this.dispatchEvent(event.type, event.data.object);
    } catch (err) {
      // Forget the event so Stripe's retry (we return non-2xx) is processed, not skipped as a duplicate.
      await this.prisma.webhookEvent
        .delete({ where: { eventId: event.id } })
        .catch(() => undefined);
      throw err;
    }
    return { received: true };
  }

  private async dispatchEvent(type: string, object: Record<string, unknown>): Promise<void> {
    switch (type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        const session = toSessionState(object);
        // Delayed methods complete first and pay later; only "paid" fulfils the order.
        if (session.paymentStatus === 'paid') await this.applyPaidSession(session);
        break;
      }
      case 'checkout.session.async_payment_failed':
        await this.onPaymentFailed(toSessionState(object));
        break;
      case 'checkout.session.expired':
        await this.onSessionExpired(toSessionState(object));
        break;
      case 'charge.refunded':
        await this.onChargeRefunded(object);
        break;
      case 'account.updated':
        await this.onAccountUpdated(object);
        break;
      default:
        this.logger.debug(`Unhandled Stripe event ${type}`);
    }
  }

  /**
   * Fulfils an order from a paid Checkout Session. Called by the webhook AND by `syncOrder`,
   * so it must be idempotent: the status flip below is an atomic claim — whichever caller
   * wins runs the side effects, the other returns.
   */
  private async applyPaidSession(session: CheckoutSessionState): Promise<void> {
    const payment = await this.prisma.payment.findFirst({
      where: { providerSessionId: session.id },
      include: { order: { include: { items: { include: { listing: true } } } } },
    });
    if (!payment) {
      this.logger.warn(`Checkout session ${session.id} has no matching Payment row`);
      return;
    }

    if (session.currency !== 'aed' || session.amountTotalFils !== toFils(payment.amountAed)) {
      this.logger.error(
        `Amount mismatch on ${session.id}: paid ${session.amountTotalFils} ${session.currency}, ` +
          `expected ${toFils(payment.amountAed)} aed — NOT fulfilling order ${payment.orderId}`,
      );
      await this.prisma.payment.updateMany({
        where: { id: payment.id, status: PaymentStatus.REQUIRES_ACTION },
        data: { status: PaymentStatus.FAILED, failureReason: 'Paid amount did not match the order' },
      });
      return;
    }

    const capture = {
      status: PaymentStatus.CAPTURED,
      capturedAt: new Date(),
      providerIntentId: session.paymentIntentId,
      failureReason: null,
    };
    const unclaimed = {
      id: payment.id,
      status: { in: [PaymentStatus.REQUIRES_ACTION, PaymentStatus.FAILED] },
    };

    // Money arrived for something we can no longer sell (cancelled order, or another buyer
    // got the listing first) → give it back instead of taking payment for nothing.
    const refundInstead = async () => {
      const claimed = await this.prisma.payment.updateMany({
        where: unclaimed,
        data: capture,
      });
      if (claimed.count === 0) return;
      await this.refundUnfulfillable(payment.id, payment.orderId, payment.order.buyerId, session);
    };

    if (payment.order.status !== OrderStatus.PENDING_PAYMENT) {
      await refundInstead();
      return;
    }

    // The payment, the order and the listings change together or not at all. Claiming each
    // listing here means two buyers paying at once can never both get it.
    try {
      await this.stateMachine.transition(
        payment.orderId,
        OrderStatus.PAID_HELD,
        null,
        'Payment captured',
        undefined,
        async (tx) => {
          const claimed = await tx.payment.updateMany({ where: unclaimed, data: capture });
          if (claimed.count === 0) throw new AlreadyApplied();
          for (const item of payment.order.items) {
            const sold = await tx.listing.updateMany({
              where: { id: item.listingId, status: ListingStatus.ACTIVE },
              data: { status: ListingStatus.SOLD, soldAt: new Date() },
            });
            if (sold.count === 0) throw new ListingGone();
            await tx.user.update({
              where: { id: item.sellerId },
              data: { itemsSoldCount: { increment: 1 } },
            });
          }
        },
      );
    } catch (err) {
      if (err instanceof AlreadyApplied) return;
      if (err instanceof ListingGone) {
        await refundInstead();
        return;
      }
      throw err;
    }

    const listingIds: string[] = [];
    for (const item of payment.order.items) {
      listingIds.push(item.listingId);
      this.events.emit(ListingEvents.Removed, { listingId: item.listingId });

      await this.notifications.dispatch({
        userId: item.sellerId,
        type: 'ITEM_SOLD',
        title: 'Item sold',
        body: 'Your listing has been sold and payment is held until delivery.',
        data: { route: 'order', orderId: payment.orderId },
      });
    }

    await this.cart.clearListingsForUser(payment.order.buyerId, listingIds);

    await this.notifications.dispatch({
      userId: payment.order.buyerId,
      type: 'ORDER_UPDATE',
      title: 'Order confirmed',
      body: 'Payment received. The seller will ship your item soon.',
      data: { route: 'order', orderId: payment.orderId },
    });
  }

  private async refundUnfulfillable(
    paymentId: string,
    orderId: string,
    buyerId: string,
    session: CheckoutSessionState,
  ): Promise<void> {
    this.logger.warn(`Order ${orderId} can no longer be fulfilled — refunding ${session.id}`);
    try {
      if (!session.paymentIntentId) throw new Error('no payment intent on paid session');
      await this.provider.refundPaymentIntent(session.paymentIntentId, `refund_${session.id}`);
    } catch (err) {
      // Undo the claim so the webhook retry / next sync tries the refund again.
      await this.prisma.payment.update({
        where: { id: paymentId },
        data: { status: PaymentStatus.REQUIRES_ACTION, capturedAt: null },
      });
      throw err;
    }

    await this.prisma.payment.update({
      where: { id: paymentId },
      data: {
        status: PaymentStatus.REFUNDED,
        refundedAt: new Date(),
        failureReason: 'Item was no longer available',
      },
    });
    const order = await this.prisma.order.findUnique({ where: { id: orderId } });
    if (order?.status === OrderStatus.PENDING_PAYMENT) {
      await this.stateMachine.transition(
        orderId,
        OrderStatus.CANCELLED,
        null,
        'Item no longer available — payment refunded',
      );
    }
    await this.notifications.dispatch({
      userId: buyerId,
      type: 'ORDER_UPDATE',
      title: 'Payment refunded',
      body: 'Sorry — this item sold to someone else first. Your payment has been refunded in full.',
      data: { route: 'order', orderId },
    });
  }

  private async onPaymentFailed(session: CheckoutSessionState): Promise<void> {
    await this.prisma.payment.updateMany({
      where: { providerSessionId: session.id, status: PaymentStatus.REQUIRES_ACTION },
      data: { status: PaymentStatus.FAILED, failureReason: 'Payment failed' },
    });
  }

  private async onSessionExpired(session: CheckoutSessionState): Promise<void> {
    const payment = await this.prisma.payment.findFirst({
      where: { providerSessionId: session.id },
      include: { order: true },
    });
    if (!payment) return;
    if (payment.status === PaymentStatus.REQUIRES_ACTION) {
      await this.prisma.payment.update({
        where: { id: payment.id },
        data: { status: PaymentStatus.FAILED, failureReason: 'Checkout expired' },
      });
    }
    if (payment.order.status === OrderStatus.PENDING_PAYMENT) {
      await this.stateMachine.transition(
        payment.orderId,
        OrderStatus.CANCELLED,
        null,
        'Checkout expired',
      );
    }
  }

  private async onChargeRefunded(obj: Record<string, unknown>): Promise<void> {
    const paymentIntentId =
      typeof obj.payment_intent === 'string'
        ? obj.payment_intent
        : (obj.payment_intent as { id?: string } | undefined)?.id;
    if (!paymentIntentId) return;
    // Stripe sends this event for partial refunds too; those don't undo the sale.
    if (obj.refunded === false) {
      this.logger.warn(`Partial refund on ${paymentIntentId}: order left as it is`);
      return;
    }

    const payment = await this.prisma.payment.findFirst({
      where: { providerIntentId: paymentIntentId },
      include: { order: true },
    });
    if (!payment) return;

    await this.prisma.payment.update({
      where: { id: payment.id },
      data: { status: PaymentStatus.REFUNDED, refundedAt: new Date() },
    });

    if (
      payment.order.status !== OrderStatus.REFUNDED &&
      payment.order.status !== OrderStatus.CANCELLED
    ) {
      try {
        await this.stateMachine.transition(
          payment.orderId,
          OrderStatus.REFUNDED,
          null,
          'Charge refunded via Stripe',
        );
        const items = await this.prisma.orderItem.findMany({
          where: { orderId: payment.orderId },
        });
        for (const item of items) {
          await this.prisma.user.updateMany({
            where: { id: item.sellerId, itemsSoldCount: { gt: 0 } },
            data: { itemsSoldCount: { decrement: 1 } },
          });
          // Restore closet inventory, unless the item already left the seller.
          if (payment.order.shippedAt) continue;
          const restored = await this.prisma.listing.updateMany({
            where: { id: item.listingId, status: ListingStatus.SOLD },
            data: { status: ListingStatus.ACTIVE, soldAt: null },
          });
          if (restored.count > 0) {
            this.events.emit(ListingEvents.Changed, { listingId: item.listingId });
          }
        }
      } catch (err) {
        this.logger.warn(
          `Could not transition order ${payment.orderId} to REFUNDED: ${(err as Error).message}`,
        );
      }
    }
  }

  private async onAccountUpdated(obj: Record<string, unknown>): Promise<void> {
    const accountId = String(obj.id ?? '');
    const chargesEnabled = Boolean(obj.charges_enabled);
    const payoutsEnabled = Boolean(obj.payouts_enabled);
    if (chargesEnabled && payoutsEnabled && accountId) {
      await this.wallet.markOnboardingComplete(accountId);
    }
  }
}
