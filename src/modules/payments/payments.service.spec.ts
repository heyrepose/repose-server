import { ListingStatus, OrderStatus, PaymentStatus, Prisma } from '@prisma/client';
import { PaymentsService } from './payments.service';

const D = (n: number) => new Prisma.Decimal(n);

const session = (over: Record<string, unknown> = {}) => ({
  id: 'cs_1',
  status: 'complete',
  paymentStatus: 'paid',
  url: null,
  expiresAt: null,
  paymentIntentId: 'pi_1',
  amountTotalFils: 17950,
  currency: 'aed',
  orderId: 'order-1',
  ...over,
});

/** Raw Stripe-shaped session object as it arrives in a webhook. */
const rawSession = (over: Record<string, unknown> = {}) => ({
  id: 'cs_1',
  status: 'complete',
  payment_status: 'paid',
  payment_intent: 'pi_1',
  amount_total: 17950,
  currency: 'aed',
  client_reference_id: 'order-1',
  ...over,
});

const makePayment = (over: { order?: Record<string, unknown>; [k: string]: unknown } = {}) => {
  const { order, ...rest } = over;
  return {
    id: 'pay-1',
    orderId: 'order-1',
    providerSessionId: 'cs_1',
    providerIntentId: null,
    amountAed: D(179.5),
    status: PaymentStatus.REQUIRES_ACTION,
    order: {
      id: 'order-1',
      buyerId: 'buyer-1',
      status: OrderStatus.PENDING_PAYMENT,
      items: [
        {
          listingId: 'l1',
          sellerId: 'seller-1',
          listing: { id: 'l1', status: ListingStatus.ACTIVE },
        },
      ],
      ...order,
    },
    ...rest,
  };
};

describe('PaymentsService', () => {
  let prisma: Record<string, Record<string, jest.Mock>>;
  let provider: Record<string, jest.Mock>;
  let stateMachine: { transition: jest.Mock };
  let notifications: { dispatch: jest.Mock };
  let wallet: { markOnboardingComplete: jest.Mock };
  let events: { emit: jest.Mock };
  let cart: { clearListingsForUser: jest.Mock };
  let service: PaymentsService;

  beforeEach(() => {
    prisma = {
      order: {
        findUnique: jest.fn().mockResolvedValue(null),
        findUniqueOrThrow: jest.fn(),
        findMany: jest.fn().mockResolvedValue([]),
      },
      payment: {
        findFirst: jest.fn().mockResolvedValue(makePayment()),
        updateMany: jest.fn().mockResolvedValue({ count: 1 }),
        update: jest.fn().mockResolvedValue({}),
        upsert: jest.fn().mockResolvedValue({}),
      },
      listing: { updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
      user: { update: jest.fn().mockResolvedValue({}), updateMany: jest.fn().mockResolvedValue({}) },
      orderItem: { findMany: jest.fn().mockResolvedValue([]) },
      webhookEvent: {
        create: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
      },
    };
    provider = {
      createCheckoutSession: jest.fn().mockResolvedValue({
        sessionId: 'cs_new',
        url: 'https://checkout.stripe.com/c/pay/cs_new',
        expiresAt: new Date('2026-11-20T10:30:00Z'),
      }),
      retrieveCheckoutSession: jest.fn(),
      expireCheckoutSession: jest.fn().mockResolvedValue(undefined),
      refundPaymentIntent: jest.fn().mockResolvedValue(undefined),
      constructWebhookEvent: jest.fn(),
    };
    // Like the real one, runs the extra writes as part of the transition.
    stateMachine = {
      transition: jest.fn(async (...args: unknown[]) => {
        await (args[5] as ((tx: unknown) => Promise<void>) | undefined)?.(prisma);
      }),
    };
    notifications = { dispatch: jest.fn().mockResolvedValue(undefined) };
    wallet = { markOnboardingComplete: jest.fn().mockResolvedValue(undefined) };
    events = { emit: jest.fn() };
    cart = { clearListingsForUser: jest.fn().mockResolvedValue(undefined) };

    service = new PaymentsService(
      prisma as never,
      { get: () => 'http://localhost:4001/' } as never,
      provider as never,
      stateMachine as never,
      notifications as never,
      wallet as never,
      events as never,
      cart as never,
    );
  });

  /** Delivers a verified webhook event of the given type. */
  const deliver = (type: string, object: Record<string, unknown>, id = 'evt_1') => {
    provider.constructWebhookEvent.mockReturnValue({ id, type, data: { object } });
    return service.handleWebhook(Buffer.from('raw'), 'sig');
  };

  // ───────────────────────────── startCheckout ─────────────────────────────

  describe('startCheckout', () => {
    const order = (over: Record<string, unknown> = {}) => ({
      id: 'order-1',
      buyerId: 'buyer-1',
      status: OrderStatus.PENDING_PAYMENT,
      totalAed: D(179.5),
      payment: null,
      buyer: { email: 'buyer@repose.ae' },
      items: [
        {
          priceAed: D(149.5),
          listing: { id: 'l1', title: 'Vintage trench', images: [{ url: 'https://img/1.jpg' }] },
        },
        { priceAed: D(30), listing: { id: 'l2', title: null, images: [] } },
      ],
      ...over,
    });

    // 2026-11-20T10:00:30Z — 30s into a minute, so the pinned expiry must still land >= 30 min out
    const NOW = Date.parse('2026-11-20T10:00:30Z');
    const MINUTE = Math.floor(NOW / 60_000);
    beforeEach(() => {
      jest.spyOn(Date, 'now').mockReturnValue(NOW);
    });
    afterEach(() => jest.restoreAllMocks());

    it('builds the session from the order itself (never from client input) and returns the URL', async () => {
      prisma.order.findUnique.mockResolvedValue(order());
      const res = await service.startCheckout('buyer-1', 'order-1');

      expect(provider.createCheckoutSession).toHaveBeenCalledWith({
        orderId: 'order-1',
        expiresAt: new Date((MINUTE + 31) * 60_000),
        customerEmail: 'buyer@repose.ae',
        items: [
          { name: 'Vintage trench', amountAed: D(149.5), imageUrl: 'https://img/1.jpg' },
          { name: 'Repose item', amountAed: D(30), imageUrl: null },
        ],
        successUrl: 'http://localhost:4001/checkout/confirmation?orderId=order-1',
        cancelUrl: 'http://localhost:4001/checkout?listingId=l1&canceled=1',
        idempotencyKey: `order_order-1_${MINUTE}`,
      });
      expect(res).toEqual({
        url: 'https://checkout.stripe.com/c/pay/cs_new',
        expiresAt: '2026-11-20T10:30:00.000Z',
      });
    });

    it('records the session on the payment row as REQUIRES_ACTION', async () => {
      prisma.order.findUnique.mockResolvedValue(order());
      await service.startCheckout('buyer-1', 'order-1');
      expect(prisma.payment.upsert).toHaveBeenCalledWith({
        where: { orderId: 'order-1' },
        create: {
          orderId: 'order-1',
          provider: 'stripe',
          providerSessionId: 'cs_new',
          amountAed: D(179.5),
          status: PaymentStatus.REQUIRES_ACTION,
        },
        update: {
          providerSessionId: 'cs_new',
          status: PaymentStatus.REQUIRES_ACTION,
          failureReason: null,
        },
      });
    });

    it.each([
      ['unknown order', null, 'PAYMENT_NOT_FOUND'],
      ['someone else\'s order', order({ buyerId: 'other' }), 'PAYMENT_FORBIDDEN'],
      ['an order that is no longer pending', order({ status: OrderStatus.PAID_HELD }), 'PAYMENT_ORDER_NOT_PENDING'],
    ])('rejects %s', async (_n, found, code) => {
      prisma.order.findUnique.mockResolvedValue(found);
      await expect(service.startCheckout('buyer-1', 'order-1')).rejects.toMatchObject({
        errorCode: code,
      });
      expect(provider.createCheckoutSession).not.toHaveBeenCalled();
    });

    it('refuses to charge when the items do not add up to the order total', async () => {
      prisma.order.findUnique.mockResolvedValue(order({ totalAed: D(999) }));
      await expect(service.startCheckout('buyer-1', 'order-1')).rejects.toMatchObject({
        errorCode: 'PAYMENT_AMOUNT_MISMATCH',
      });
      expect(provider.createCheckoutSession).not.toHaveBeenCalled();
    });

    it('reuses a still-open session instead of creating another', async () => {
      prisma.order.findUnique.mockResolvedValue(
        order({ payment: { providerSessionId: 'cs_open' } }),
      );
      provider.retrieveCheckoutSession.mockResolvedValue(
        session({
          id: 'cs_open',
          status: 'open',
          paymentStatus: 'unpaid',
          url: 'https://checkout.stripe.com/c/pay/cs_open',
          expiresAt: new Date('2026-11-20T11:00:00Z'),
        }),
      );
      const res = await service.startCheckout('buyer-1', 'order-1');
      expect(res.url).toBe('https://checkout.stripe.com/c/pay/cs_open');
      expect(provider.createCheckoutSession).not.toHaveBeenCalled();
    });

    it('creates a fresh session once the previous one expired, with a distinct idempotency key', async () => {
      prisma.order.findUnique.mockResolvedValue(
        order({ payment: { providerSessionId: 'cs_old' } }),
      );
      provider.retrieveCheckoutSession.mockResolvedValue(
        session({ id: 'cs_old', status: 'expired', paymentStatus: 'unpaid' }),
      );
      await service.startCheckout('buyer-1', 'order-1');
      expect(provider.createCheckoutSession.mock.calls[0][0].idempotencyKey).toBe(
        `order_order-1_after_cs_old_${MINUTE}`,
      );
    });

    it('sends identical parameters for repeat calls in the same minute, so the idempotency key is accepted', async () => {
      prisma.order.findUnique.mockResolvedValue(order());
      await service.startCheckout('buyer-1', 'order-1'); // e.g. a double-click
      await service.startCheckout('buyer-1', 'order-1');
      const [first, second] = provider.createCheckoutSession.mock.calls.map((c) => c[0]);
      expect(second).toEqual(first);
    });

    it('expires the hosted page 30-31 minutes out wherever in the minute the request lands (Stripe minimum is 30)', async () => {
      prisma.order.findUnique.mockResolvedValue(order());
      for (const offsetMs of [0, 1, 30_000, 59_999]) {
        jest.spyOn(Date, 'now').mockReturnValue(MINUTE * 60_000 + offsetMs);
        provider.createCheckoutSession.mockClear();
        await service.startCheckout('buyer-1', 'order-1');
        const { expiresAt } = provider.createCheckoutSession.mock.calls[0][0];
        const minutesAhead = (expiresAt.getTime() - Date.now()) / 60_000;
        expect(minutesAhead).toBeGreaterThanOrEqual(30);
        expect(minutesAhead).toBeLessThanOrEqual(31);
      }
    });

    it('uses a different key (and expiry) in a later minute, so a stale attempt is not replayed', async () => {
      prisma.order.findUnique.mockResolvedValue(order());
      await service.startCheckout('buyer-1', 'order-1');
      jest.spyOn(Date, 'now').mockReturnValue(NOW + 120_000);
      await service.startCheckout('buyer-1', 'order-1');
      const [first, second] = provider.createCheckoutSession.mock.calls.map((c) => c[0]);
      expect(second.idempotencyKey).not.toBe(first.idempotencyKey);
      expect(second.expiresAt.getTime()).toBeGreaterThan(first.expiresAt.getTime());
    });

    it('if the previous session was in fact paid, fulfils it and refuses a second charge', async () => {
      prisma.order.findUnique.mockResolvedValue(
        order({ payment: { providerSessionId: 'cs_1' } }),
      );
      provider.retrieveCheckoutSession.mockResolvedValue(session());
      await expect(service.startCheckout('buyer-1', 'order-1')).rejects.toMatchObject({
        errorCode: 'PAYMENT_ORDER_NOT_PENDING',
      });
      expect(provider.createCheckoutSession).not.toHaveBeenCalled();
      expect(stateMachine.transition).toHaveBeenCalledWith(
        'order-1',
        OrderStatus.PAID_HELD,
        null,
        'Payment captured',
        undefined,
        expect.any(Function),
      );
    });
  });

  // ───────────────────────────── webhook: fulfilment ─────────────────────────────

  describe('checkout.session.completed', () => {
    it('captures the payment, holds the order, marks listings sold, and notifies both sides', async () => {
      await deliver('checkout.session.completed', rawSession());

      expect(prisma.payment.updateMany.mock.calls[0][0]).toMatchObject({
        where: { id: 'pay-1', status: { in: [PaymentStatus.REQUIRES_ACTION, PaymentStatus.FAILED] } },
        data: { status: PaymentStatus.CAPTURED, providerIntentId: 'pi_1', failureReason: null },
      });
      expect(stateMachine.transition).toHaveBeenCalledWith(
        'order-1',
        OrderStatus.PAID_HELD,
        null,
        'Payment captured',
        undefined,
        expect.any(Function),
      );
      expect(prisma.listing.updateMany).toHaveBeenCalledWith({
        where: { id: 'l1', status: ListingStatus.ACTIVE },
        data: { status: ListingStatus.SOLD, soldAt: expect.any(Date) },
      });
      expect(prisma.user.update).toHaveBeenCalledWith({
        where: { id: 'seller-1' },
        data: { itemsSoldCount: { increment: 1 } },
      });
      expect(cart.clearListingsForUser).toHaveBeenCalledWith('buyer-1', ['l1']);
      expect(notifications.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'seller-1', type: 'ITEM_SOLD' }),
      );
      expect(notifications.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'buyer-1', type: 'ORDER_UPDATE', title: 'Order confirmed' }),
      );
      expect(provider.refundPaymentIntent).not.toHaveBeenCalled();
    });

    it('does nothing for a completed-but-unpaid session (delayed payment methods)', async () => {
      await deliver('checkout.session.completed', rawSession({ payment_status: 'unpaid' }));
      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
      expect(stateMachine.transition).not.toHaveBeenCalled();
    });

    it('fulfils on async_payment_succeeded', async () => {
      await deliver('checkout.session.async_payment_succeeded', rawSession());
      expect(stateMachine.transition).toHaveBeenCalledWith(
        'order-1',
        OrderStatus.PAID_HELD,
        null,
        'Payment captured',
        undefined,
        expect.any(Function),
      );
    });

    it('ignores a session with no matching payment row', async () => {
      prisma.payment.findFirst.mockResolvedValue(null);
      await deliver('checkout.session.completed', rawSession({ id: 'cs_unknown' }));
      expect(prisma.payment.updateMany).not.toHaveBeenCalled();
      expect(stateMachine.transition).not.toHaveBeenCalled();
    });

    it('is idempotent: when another caller already claimed the payment, no side effects run', async () => {
      prisma.payment.updateMany.mockResolvedValue({ count: 0 });
      await deliver('checkout.session.completed', rawSession());
      expect(prisma.listing.updateMany).not.toHaveBeenCalled();
      expect(notifications.dispatch).not.toHaveBeenCalled();
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(provider.refundPaymentIntent).not.toHaveBeenCalled();
    });

    it.each([
      ['a different amount', { amount_total: 100 }],
      ['a different currency', { currency: 'usd' }],
      ['no amount', { amount_total: undefined }],
    ])('does NOT fulfil when Stripe reports %s than the order', async (_n, over) => {
      await deliver('checkout.session.completed', rawSession(over));

      expect(stateMachine.transition).not.toHaveBeenCalled();
      expect(notifications.dispatch).not.toHaveBeenCalled();
      expect(prisma.payment.updateMany).toHaveBeenCalledTimes(1);
      expect(prisma.payment.updateMany.mock.calls[0][0].data).toMatchObject({
        status: PaymentStatus.FAILED,
      });
      expect(provider.refundPaymentIntent).not.toHaveBeenCalled();
    });
  });

  describe('paid but no longer fulfillable (refund instead of taking money for nothing)', () => {
    it('refunds when another buyer already got the listing', async () => {
      prisma.payment.findFirst.mockResolvedValue(
        makePayment({
          order: {
            items: [
              { listingId: 'l1', sellerId: 's', listing: { id: 'l1', status: ListingStatus.SOLD } },
            ],
          },
        }),
      );
      prisma.order.findUnique.mockResolvedValue({ id: 'order-1', status: OrderStatus.PENDING_PAYMENT });
      // The claim on the listing is what decides, even if both buyers pay at once.
      prisma.listing.updateMany.mockResolvedValue({ count: 0 });

      await deliver('checkout.session.completed', rawSession());

      expect(provider.refundPaymentIntent).toHaveBeenCalledWith('pi_1', 'refund_cs_1');
      expect(prisma.payment.update).toHaveBeenCalledWith({
        where: { id: 'pay-1' },
        data: expect.objectContaining({ status: PaymentStatus.REFUNDED }),
      });
      expect(stateMachine.transition).toHaveBeenCalledWith(
        'order-1',
        OrderStatus.CANCELLED,
        null,
        expect.stringContaining('refunded'),
      );
      // never counts a sale for the buyer who lost
      expect(prisma.user.update).not.toHaveBeenCalled();
      expect(notifications.dispatch).toHaveBeenCalledWith(
        expect.objectContaining({ userId: 'buyer-1', title: 'Payment refunded' }),
      );
    });

    it('refunds when the order was cancelled before the payment landed', async () => {
      prisma.payment.findFirst.mockResolvedValue(
        makePayment({ order: { status: OrderStatus.CANCELLED } }),
      );
      prisma.order.findUnique.mockResolvedValue({ id: 'order-1', status: OrderStatus.CANCELLED });

      await deliver('checkout.session.completed', rawSession());

      expect(provider.refundPaymentIntent).toHaveBeenCalledTimes(1);
      expect(stateMachine.transition).not.toHaveBeenCalled(); // already cancelled
    });

    it('undoes the claim and rethrows if the refund fails, so a retry can try again', async () => {
      prisma.payment.findFirst.mockResolvedValue(
        makePayment({ order: { status: OrderStatus.CANCELLED } }),
      );
      provider.refundPaymentIntent.mockRejectedValue(new Error('stripe down'));

      await expect(deliver('checkout.session.completed', rawSession())).rejects.toThrow('stripe down');

      expect(prisma.payment.update).toHaveBeenCalledWith({
        where: { id: 'pay-1' },
        data: { status: PaymentStatus.REQUIRES_ACTION, capturedAt: null },
      });
      // …and the webhook event is forgotten so Stripe's redelivery is processed
      expect(prisma.webhookEvent.delete).toHaveBeenCalledWith({ where: { eventId: 'evt_1' } });
    });
  });

  // ───────────────────────────── webhook: plumbing ─────────────────────────────

  describe('webhook plumbing', () => {
    it('ignores an event id it has already processed', async () => {
      prisma.webhookEvent.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('dup', { code: 'P2002', clientVersion: 'x' }),
      );
      await expect(deliver('checkout.session.completed', rawSession())).resolves.toEqual({
        received: true,
      });
      expect(stateMachine.transition).not.toHaveBeenCalled();
    });

    it('lets signature failures through untouched and records nothing', async () => {
      provider.constructWebhookEvent.mockImplementation(() => {
        throw Object.assign(new Error('bad sig'), { errorCode: 'PAYMENT_WEBHOOK_INVALID' });
      });
      await expect(service.handleWebhook(Buffer.from('x'), 'bad')).rejects.toMatchObject({
        errorCode: 'PAYMENT_WEBHOOK_INVALID',
      });
      expect(prisma.webhookEvent.create).not.toHaveBeenCalled();
    });

    it('passes the RAW body and signature to verification', async () => {
      provider.constructWebhookEvent.mockReturnValue({ id: 'e', type: 'x', data: { object: {} } });
      const raw = Buffer.from('{"exact":"bytes"}');
      await service.handleWebhook(raw, 't=1,v1=sig');
      expect(provider.constructWebhookEvent).toHaveBeenCalledWith(raw, 't=1,v1=sig');
    });

    it('acknowledges unknown event types', async () => {
      await expect(deliver('customer.created', {})).resolves.toEqual({ received: true });
    });

    it('marks onboarding complete when a Connect account is fully enabled', async () => {
      await deliver('account.updated', { id: 'acct_1', charges_enabled: true, payouts_enabled: true });
      expect(wallet.markOnboardingComplete).toHaveBeenCalledWith('acct_1');
    });

    it('does not mark onboarding complete while payouts are disabled', async () => {
      await deliver('account.updated', { id: 'acct_1', charges_enabled: true, payouts_enabled: false });
      expect(wallet.markOnboardingComplete).not.toHaveBeenCalled();
    });
  });

  describe('checkout.session.expired / async failure', () => {
    it('fails the payment and cancels the still-pending order', async () => {
      await deliver('checkout.session.expired', rawSession({ status: 'expired', payment_status: 'unpaid' }));
      expect(prisma.payment.update).toHaveBeenCalledWith({
        where: { id: 'pay-1' },
        data: { status: PaymentStatus.FAILED, failureReason: 'Checkout expired' },
      });
      expect(stateMachine.transition).toHaveBeenCalledWith(
        'order-1',
        OrderStatus.CANCELLED,
        null,
        'Checkout expired',
      );
    });

    it('leaves an order alone if it already moved on (e.g. paid via a newer session)', async () => {
      prisma.payment.findFirst.mockResolvedValue(
        makePayment({ status: PaymentStatus.CAPTURED, order: { status: OrderStatus.PAID_HELD } }),
      );
      await deliver('checkout.session.expired', rawSession({ status: 'expired' }));
      expect(prisma.payment.update).not.toHaveBeenCalled();
      expect(stateMachine.transition).not.toHaveBeenCalled();
    });

    it('async_payment_failed marks only an unpaid payment as failed (the buyer can retry)', async () => {
      await deliver('checkout.session.async_payment_failed', rawSession({ payment_status: 'unpaid' }));
      expect(prisma.payment.updateMany).toHaveBeenCalledWith({
        where: { providerSessionId: 'cs_1', status: PaymentStatus.REQUIRES_ACTION },
        data: { status: PaymentStatus.FAILED, failureReason: 'Payment failed' },
      });
      expect(stateMachine.transition).not.toHaveBeenCalled();
    });
  });

  describe('charge.refunded', () => {
    it('does not hand a contested listing back to sale when the order was already cancelled', async () => {
      prisma.payment.findFirst.mockResolvedValue(
        makePayment({ providerIntentId: 'pi_1', order: { status: OrderStatus.CANCELLED } }),
      );
      await deliver('charge.refunded', { payment_intent: 'pi_1' });
      expect(prisma.payment.update).toHaveBeenCalledWith({
        where: { id: 'pay-1' },
        data: expect.objectContaining({ status: PaymentStatus.REFUNDED }),
      });
      expect(prisma.listing.updateMany).not.toHaveBeenCalled();
      expect(stateMachine.transition).not.toHaveBeenCalled();
    });

    it('leaves the order alone for a partial refund', async () => {
      await deliver('charge.refunded', { payment_intent: 'pi_1', refunded: false });
      expect(prisma.payment.update).not.toHaveBeenCalled();
      expect(stateMachine.transition).not.toHaveBeenCalled();
    });

    it('refunds a paid order: transitions it and restores the listing', async () => {
      prisma.payment.findFirst.mockResolvedValue(
        makePayment({ providerIntentId: 'pi_1', order: { status: OrderStatus.PAID_HELD } }),
      );
      prisma.orderItem.findMany.mockResolvedValue([{ sellerId: 'seller-1', listingId: 'l1' }]);
      await deliver('charge.refunded', { payment_intent: 'pi_1' });
      expect(stateMachine.transition).toHaveBeenCalledWith(
        'order-1',
        OrderStatus.REFUNDED,
        null,
        'Charge refunded via Stripe',
      );
      expect(prisma.listing.updateMany).toHaveBeenCalledWith({
        where: { id: 'l1', status: ListingStatus.SOLD },
        data: { status: ListingStatus.ACTIVE, soldAt: null },
      });
    });
  });

  // ───────────────────────────── syncOrder ─────────────────────────────

  describe('syncOrder', () => {
    const pending = (over: Record<string, unknown> = {}) => ({
      id: 'order-1',
      buyerId: 'buyer-1',
      status: OrderStatus.PENDING_PAYMENT,
      payment: { providerSessionId: 'cs_1', status: PaymentStatus.REQUIRES_ACTION },
      ...over,
    });

    it('fulfils the order when Stripe says the session is paid (webhook not forwarded yet)', async () => {
      prisma.order.findUnique.mockResolvedValue(pending());
      prisma.order.findUniqueOrThrow.mockResolvedValue({
        id: 'order-1',
        status: OrderStatus.PAID_HELD,
        payment: { status: PaymentStatus.CAPTURED },
      });
      provider.retrieveCheckoutSession.mockResolvedValue(session());

      const res = await service.syncOrder('buyer-1', 'order-1');

      expect(provider.retrieveCheckoutSession).toHaveBeenCalledWith('cs_1');
      expect(stateMachine.transition).toHaveBeenCalledWith(
        'order-1',
        OrderStatus.PAID_HELD,
        null,
        'Payment captured',
        undefined,
        expect.any(Function),
      );
      expect(res).toEqual({
        orderId: 'order-1',
        status: OrderStatus.PAID_HELD,
        paymentStatus: PaymentStatus.CAPTURED,
      });
    });

    it('does not fulfil an unpaid session', async () => {
      prisma.order.findUnique.mockResolvedValue(pending());
      prisma.order.findUniqueOrThrow.mockResolvedValue({
        id: 'order-1',
        status: OrderStatus.PENDING_PAYMENT,
        payment: { status: PaymentStatus.REQUIRES_ACTION },
      });
      provider.retrieveCheckoutSession.mockResolvedValue(
        session({ status: 'open', paymentStatus: 'unpaid' }),
      );
      await service.syncOrder('buyer-1', 'order-1');
      expect(stateMachine.transition).not.toHaveBeenCalled();
    });

    it('cancels the order when the session expired', async () => {
      prisma.order.findUnique.mockResolvedValue(pending());
      prisma.order.findUniqueOrThrow.mockResolvedValue({
        id: 'order-1',
        status: OrderStatus.CANCELLED,
        payment: null,
      });
      provider.retrieveCheckoutSession.mockResolvedValue(
        session({ status: 'expired', paymentStatus: 'unpaid' }),
      );
      await service.syncOrder('buyer-1', 'order-1');
      expect(stateMachine.transition).toHaveBeenCalledWith(
        'order-1',
        OrderStatus.CANCELLED,
        null,
        'Checkout expired',
      );
    });

    it("never asks Stripe about another buyer's order", async () => {
      prisma.order.findUnique.mockResolvedValue(pending({ buyerId: 'someone-else' }));
      await expect(service.syncOrder('buyer-1', 'order-1')).rejects.toMatchObject({
        errorCode: 'PAYMENT_FORBIDDEN',
      });
      expect(provider.retrieveCheckoutSession).not.toHaveBeenCalled();
    });

    it('skips Stripe entirely once the order is no longer pending', async () => {
      prisma.order.findUnique.mockResolvedValue(pending({ status: OrderStatus.SHIPPED }));
      prisma.order.findUniqueOrThrow.mockResolvedValue({
        id: 'order-1',
        status: OrderStatus.SHIPPED,
        payment: { status: PaymentStatus.CAPTURED },
      });
      await service.syncOrder('buyer-1', 'order-1');
      expect(provider.retrieveCheckoutSession).not.toHaveBeenCalled();
    });
  });

  // ───────────────────────────── abandoning orders ─────────────────────────────

  describe('abandonOrder / abandonPendingOrders', () => {
    it('expires the session, fails the payment and cancels the order', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: 'order-1',
        status: OrderStatus.PENDING_PAYMENT,
        payment: { id: 'pay-1', providerSessionId: 'cs_1', status: PaymentStatus.REQUIRES_ACTION },
      });
      await service.abandonOrder('order-1', 'Superseded');

      expect(provider.expireCheckoutSession).toHaveBeenCalledWith('cs_1');
      expect(prisma.payment.update).toHaveBeenCalledWith({
        where: { id: 'pay-1' },
        data: { status: PaymentStatus.FAILED, failureReason: 'Superseded' },
      });
      expect(stateMachine.transition).toHaveBeenCalledWith(
        'order-1',
        OrderStatus.CANCELLED,
        null,
        'Superseded',
      );
    });

    it('never touches an order that is already paid', async () => {
      prisma.order.findUnique.mockResolvedValue({
        id: 'order-1',
        status: OrderStatus.PAID_HELD,
        payment: { id: 'pay-1', providerSessionId: 'cs_1' },
      });
      await service.abandonOrder('order-1', 'x');
      expect(provider.expireCheckoutSession).not.toHaveBeenCalled();
      expect(stateMachine.transition).not.toHaveBeenCalled();
    });

    it('still cancels the order if expiring the Stripe session fails', async () => {
      provider.expireCheckoutSession.mockRejectedValue(new Error('network'));
      prisma.order.findUnique.mockResolvedValue({
        id: 'order-1',
        status: OrderStatus.PENDING_PAYMENT,
        payment: { id: 'pay-1', providerSessionId: 'cs_1', status: PaymentStatus.REQUIRES_ACTION },
      });
      await service.abandonOrder('order-1', 'x');
      expect(stateMachine.transition).toHaveBeenCalled();
    });

    it("abandons all of a buyer's unpaid orders for the listing being re-checked-out", async () => {
      prisma.order.findMany.mockResolvedValue([{ id: 'a' }, { id: 'b' }]);
      prisma.order.findUnique.mockResolvedValue({
        id: 'x',
        status: OrderStatus.PENDING_PAYMENT,
        payment: null,
      });
      await service.abandonPendingOrders('buyer-1', ['l1']);

      expect(prisma.order.findMany.mock.calls[0][0].where).toMatchObject({
        buyerId: 'buyer-1',
        status: OrderStatus.PENDING_PAYMENT,
        items: { some: { listingId: { in: ['l1'] } } },
      });
      expect(stateMachine.transition).toHaveBeenCalledTimes(2);
    });
  });
});
