import { Prisma } from '@prisma/client';
import { StripePaymentProvider, toSessionState } from './stripe-payment.provider';

const sessions = { create: jest.fn(), retrieve: jest.fn(), expire: jest.fn() };
const refunds = { create: jest.fn() };
const constructEvent = jest.fn();

jest.mock('stripe', () =>
  jest.fn().mockImplementation(() => ({
    checkout: { sessions },
    refunds,
    webhooks: { constructEvent },
    accounts: { create: jest.fn() },
    accountLinks: { create: jest.fn() },
    transfers: { create: jest.fn() },
  })),
);

const D = (n: number) => new Prisma.Decimal(n);

/** Runs a sync function and returns what it threw (fails the test if it didn't throw). */
function thrown(fn: () => unknown): Record<string, unknown> {
  try {
    fn();
  } catch (e) {
    return e as Record<string, unknown>;
  }
  throw new Error('expected the call to throw');
}

const build = (env: Record<string, string | undefined>) =>
  new StripePaymentProvider({ get: (k: string) => env[k] } as never);

describe('StripePaymentProvider', () => {
  beforeEach(() => jest.clearAllMocks());

  describe('without STRIPE_SECRET_KEY (there is no mock mode)', () => {
    const provider = build({});

    it.each([
      ['createCheckoutSession', () => provider.createCheckoutSession({} as never)],
      ['retrieveCheckoutSession', () => provider.retrieveCheckoutSession('cs_1')],
      ['refundPaymentIntent', () => provider.refundPaymentIntent('pi_1', 'k')],
      ['createPayout', () => provider.createPayout({ stripeAccountId: 'a', amountAed: D(1), reference: 'r' })],
      [
        'createConnectOnboardingLink',
        () =>
          provider.createConnectOnboardingLink({
            userId: 'u',
            existingAccountId: null,
            returnUrl: 'x',
            refreshUrl: 'y',
          }),
      ],
    ])('%s fails with 503 PAYMENT_NOT_CONFIGURED instead of pretending to succeed', async (_n, call) => {
      await expect(call()).rejects.toMatchObject({
        errorCode: 'PAYMENT_NOT_CONFIGURED',
        status: 503,
      });
    });

    it('refuses webhooks — an unsigned JSON body is never trusted', () => {
      const forged = JSON.stringify({
        id: 'evt_forged',
        type: 'checkout.session.completed',
        data: { object: { payment_status: 'paid' } },
      });
      expect(thrown(() => provider.constructWebhookEvent(forged, undefined))).toMatchObject({
        errorCode: 'PAYMENT_NOT_CONFIGURED',
      });
    });
  });

  describe('webhooks', () => {
    it('requires a webhook secret even when the API key is set', () => {
      const provider = build({ STRIPE_SECRET_KEY: 'sk_test_x' });
      expect(thrown(() => provider.constructWebhookEvent('{}', 'sig'))).toMatchObject({
        errorCode: 'PAYMENT_NOT_CONFIGURED',
      });
    });

    const provider = build({ STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' });

    it('rejects a missing signature with 400', () => {
      expect(thrown(() => provider.constructWebhookEvent('{}', undefined))).toMatchObject({
        errorCode: 'PAYMENT_WEBHOOK_INVALID',
        status: 400,
      });
      expect(constructEvent).not.toHaveBeenCalled();
    });

    it('rejects a bad signature with 400', () => {
      constructEvent.mockImplementation(() => {
        throw new Error('No signatures found matching');
      });
      expect(thrown(() => provider.constructWebhookEvent('{}', 'bad'))).toMatchObject({
        errorCode: 'PAYMENT_WEBHOOK_INVALID',
        status: 400,
      });
    });

    it('verifies against the raw body and the secret, then returns the event', () => {
      constructEvent.mockReturnValue({
        id: 'evt_1',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_1' } },
      });
      const raw = Buffer.from('{"raw":true}');
      const event = provider.constructWebhookEvent(raw, 't=1,v1=abc');

      expect(constructEvent).toHaveBeenCalledWith(raw, 't=1,v1=abc', 'whsec_x');
      expect(event).toEqual({
        id: 'evt_1',
        type: 'checkout.session.completed',
        data: { object: { id: 'cs_1' } },
      });
    });
  });

  describe('createCheckoutSession', () => {
    const provider = build({ STRIPE_SECRET_KEY: 'sk_test_x', STRIPE_WEBHOOK_SECRET: 'whsec_x' });
    const input = {
      orderId: 'order-1',
      customerEmail: 'buyer@repose.ae',
      items: [
        { name: 'Vintage trench', amountAed: D(149.5), imageUrl: 'https://res.cloudinary.com/x.jpg' },
        { name: 'Silk scarf', amountAed: D(30), imageUrl: 'http://insecure/x.jpg' },
      ],
      successUrl: 'http://localhost:4001/checkout/confirmation?orderId=order-1',
      cancelUrl: 'http://localhost:4001/checkout?canceled=1',
      expiresAt: new Date('2026-11-20T10:31:00Z'),
      idempotencyKey: 'order_order-1',
    };

    it('builds hosted-Checkout params from the server-side order (AED, fils, one unit each)', async () => {
      sessions.create.mockResolvedValue({
        id: 'cs_test_1',
        url: 'https://checkout.stripe.com/c/pay/cs_test_1',
        expires_at: 1_900_000_000,
      });

      const res = await provider.createCheckoutSession(input);

      const [params, opts] = sessions.create.mock.calls[0];
      expect(params).toMatchObject({
        mode: 'payment',
        client_reference_id: 'order-1',
        customer_email: 'buyer@repose.ae',
        metadata: { orderId: 'order-1' },
        payment_intent_data: { metadata: { orderId: 'order-1' }, transfer_group: 'order-1' },
        success_url: input.successUrl,
        cancel_url: input.cancelUrl,
      });
      expect(params.line_items).toEqual([
        {
          quantity: 1,
          price_data: {
            currency: 'aed',
            unit_amount: 14950,
            product_data: { name: 'Vintage trench', images: ['https://res.cloudinary.com/x.jpg'] },
          },
        },
        {
          quantity: 1,
          price_data: { currency: 'aed', unit_amount: 3000, product_data: { name: 'Silk scarf' } },
        },
      ]);
      expect(opts).toEqual({ idempotencyKey: 'order_order-1' });
      // expiry is taken from the caller (not the wall clock) so repeated calls with the same
      // idempotency key send identical parameters — Stripe rejects the key otherwise
      expect(params.expires_at).toBe(Math.floor(input.expiresAt.getTime() / 1000));
      expect(res).toEqual({
        sessionId: 'cs_test_1',
        url: 'https://checkout.stripe.com/c/pay/cs_test_1',
        expiresAt: new Date(1_900_000_000 * 1000),
      });
    });

    it('omits customer_email when the buyer has none (Checkout then asks for it)', async () => {
      sessions.create.mockResolvedValue({ id: 'cs', url: 'https://x', expires_at: 1_900_000_000 });
      await provider.createCheckoutSession({ ...input, customerEmail: null });
      expect(sessions.create.mock.calls[0][0]).not.toHaveProperty('customer_email');
    });

    it('turns any Stripe failure into a generic 502 without leaking details', async () => {
      sessions.create.mockRejectedValue(new Error('Invalid API Key provided: sk_test_***abc'));
      await expect(provider.createCheckoutSession(input)).rejects.toMatchObject({
        errorCode: 'PAYMENT_PROVIDER_ERROR',
        status: 502,
        message: expect.not.stringContaining('API Key'),
      });
    });

    it('fails if Stripe returns no url', async () => {
      sessions.create.mockResolvedValue({ id: 'cs', url: null, expires_at: 1_900_000_000 });
      await expect(provider.createCheckoutSession(input)).rejects.toMatchObject({
        errorCode: 'PAYMENT_PROVIDER_ERROR',
      });
    });
  });

  describe('expireCheckoutSession', () => {
    const provider = build({ STRIPE_SECRET_KEY: 'sk_test_x' });

    it('swallows "already expired/complete" errors', async () => {
      sessions.expire.mockRejectedValue(new Error('Only open sessions can be expired'));
      await expect(provider.expireCheckoutSession('cs_1')).resolves.toBeUndefined();
    });
  });

  describe('refundPaymentIntent', () => {
    it('refunds the whole payment, idempotently', async () => {
      const provider = build({ STRIPE_SECRET_KEY: 'sk_test_x' });
      refunds.create.mockResolvedValue({});
      await provider.refundPaymentIntent('pi_1', 'refund_cs_1');
      expect(refunds.create).toHaveBeenCalledWith(
        { payment_intent: 'pi_1' },
        { idempotencyKey: 'refund_cs_1' },
      );
    });
  });
});

describe('toSessionState', () => {
  it('maps an API/webhook session object', () => {
    expect(
      toSessionState({
        id: 'cs_1',
        status: 'complete',
        payment_status: 'paid',
        payment_intent: 'pi_1',
        amount_total: 17950,
        currency: 'AED',
        client_reference_id: 'order-1',
        url: null,
        expires_at: 1_900_000_000,
      }),
    ).toEqual({
      id: 'cs_1',
      status: 'complete',
      paymentStatus: 'paid',
      url: null,
      expiresAt: new Date(1_900_000_000 * 1000),
      paymentIntentId: 'pi_1',
      amountTotalFils: 17950,
      currency: 'aed',
      orderId: 'order-1',
    });
  });

  it('handles an expanded payment_intent object and falls back to metadata.orderId', () => {
    const s = toSessionState({
      id: 'cs_2',
      payment_intent: { id: 'pi_2' },
      metadata: { orderId: 'order-2' },
    });
    expect(s.paymentIntentId).toBe('pi_2');
    expect(s.orderId).toBe('order-2');
    expect(s.status).toBe('open');
    expect(s.paymentStatus).toBe('unpaid');
  });
});
