import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import Stripe from 'stripe';
import type { AppConfig } from '../../config/configuration';
import { toFils } from '../orders/money.util';
import {
  CheckoutSessionResult,
  CheckoutSessionState,
  ConstructedWebhookEvent,
  CreateCheckoutSessionInput,
  CreateConnectOnboardingInput,
  CreateConnectOnboardingResult,
  CreatePayoutInput,
  PaymentProvider,
} from './payment-provider.interface';
import {
  PaymentNotConfiguredException,
  PaymentProviderException,
  PaymentRejectedException,
  PaymentWebhookInvalidException,
} from './payments.errors';

/** Stripe error types that mean the request was not carried out. */
const REFUSED = new Set([
  'StripeInvalidRequestError',
  'StripeCardError',
  'StripeAuthenticationError',
  'StripePermissionError',
]);

/**
 * Stripe is the only provider and there is no mock: with no STRIPE_SECRET_KEY every
 * operation fails with 503 PAYMENT_NOT_CONFIGURED instead of pretending to succeed.
 */
@Injectable()
export class StripePaymentProvider implements PaymentProvider {
  private readonly logger = new Logger(StripePaymentProvider.name);
  private readonly stripe: Stripe | null;
  private readonly webhookSecret: string | undefined;

  constructor(private readonly config: ConfigService<AppConfig, true>) {
    const secret = this.config.get('STRIPE_SECRET_KEY', { infer: true });
    this.webhookSecret = this.config.get('STRIPE_WEBHOOK_SECRET', { infer: true });
    this.stripe = secret ? new Stripe(secret, { apiVersion: '2025-02-24.acacia' }) : null;
    if (!this.stripe) {
      this.logger.warn('STRIPE_SECRET_KEY is not set — payment endpoints will return 503');
    } else if (!this.webhookSecret) {
      this.logger.warn(
        'STRIPE_WEBHOOK_SECRET is not set — Stripe webhooks will be rejected. ' +
          'Locally: install the Stripe CLI, run `node scripts/stripe-listen.cjs`, and set STRIPE_WEBHOOK_SECRET ' +
          'to the secret from `stripe listen --print-secret`.',
      );
    }
  }

  private client(): Stripe {
    if (!this.stripe) throw new PaymentNotConfiguredException();
    return this.stripe;
  }

  /** Logs the Stripe error (never returned to clients) and surfaces a generic 502. */
  private fail(action: string, err: unknown): never {
    this.logger.error(`Stripe ${action} failed: ${(err as Error).message}`);
    throw new PaymentProviderException();
  }

  /**
   * For calls that move money: a request Stripe turned down is reported
   * differently from one whose outcome we can't know (timeouts, Stripe errors).
   */
  private failTransfer(action: string, err: unknown): never {
    const type = (err as { type?: string }).type;
    if (type && REFUSED.has(type)) {
      this.logger.error(`Stripe ${action} refused: ${(err as Error).message}`);
      throw new PaymentRejectedException();
    }
    return this.fail(action, err);
  }

  async createCheckoutSession(
    input: CreateCheckoutSessionInput,
  ): Promise<CheckoutSessionResult> {
    const stripe = this.client();
    try {
      const session = await stripe.checkout.sessions.create(
        {
          mode: 'payment',
          client_reference_id: input.orderId,
          metadata: { orderId: input.orderId },
          ...(input.customerEmail ? { customer_email: input.customerEmail } : {}),
          line_items: input.items.map((item) => ({
            quantity: 1,
            price_data: {
              currency: 'aed',
              unit_amount: toFils(item.amountAed),
              product_data: {
                name: item.name.slice(0, 250),
                ...(item.imageUrl?.startsWith('https://') ? { images: [item.imageUrl] } : {}),
              },
            },
          })),
          payment_intent_data: {
            metadata: { orderId: input.orderId },
            transfer_group: input.orderId,
          },
          expires_at: Math.floor(input.expiresAt.getTime() / 1000),
          success_url: input.successUrl,
          cancel_url: input.cancelUrl,
        },
        { idempotencyKey: input.idempotencyKey },
      );
      if (!session.url) this.fail('checkout.sessions.create', new Error('no url returned'));
      return {
        sessionId: session.id,
        url: session.url as string,
        expiresAt: new Date(session.expires_at * 1000),
      };
    } catch (err) {
      if (err instanceof PaymentProviderException) throw err;
      return this.fail('checkout.sessions.create', err);
    }
  }

  async retrieveCheckoutSession(sessionId: string): Promise<CheckoutSessionState> {
    const stripe = this.client();
    try {
      const session = await stripe.checkout.sessions.retrieve(sessionId);
      return toSessionState(session as unknown as Record<string, unknown>);
    } catch (err) {
      return this.fail('checkout.sessions.retrieve', err);
    }
  }

  async expireCheckoutSession(sessionId: string): Promise<void> {
    const stripe = this.client();
    try {
      await stripe.checkout.sessions.expire(sessionId);
    } catch (err) {
      // Already expired / completed is fine — the caller only wants it unusable.
      this.logger.debug(`expire ${sessionId}: ${(err as Error).message}`);
    }
  }

  async refundPaymentIntent(paymentIntentId: string, idempotencyKey: string): Promise<void> {
    const stripe = this.client();
    try {
      await stripe.refunds.create({ payment_intent: paymentIntentId }, { idempotencyKey });
    } catch (err) {
      this.failTransfer('refunds.create', err);
    }
  }

  async createConnectOnboardingLink(
    input: CreateConnectOnboardingInput,
  ): Promise<CreateConnectOnboardingResult> {
    const stripe = this.client();
    try {
      let accountId = input.existingAccountId;
      if (!accountId) {
        const account = await stripe.accounts.create({
          type: 'express',
          country: 'AE',
          capabilities: { transfers: { requested: true } },
          metadata: { userId: input.userId },
        });
        accountId = account.id;
      }

      const link = await stripe.accountLinks.create({
        account: accountId,
        refresh_url: input.refreshUrl,
        return_url: input.returnUrl,
        type: 'account_onboarding',
      });
      return { stripeAccountId: accountId, onboardingUrl: link.url };
    } catch (err) {
      return this.fail('connect onboarding', err);
    }
  }

  async createPayout(input: CreatePayoutInput): Promise<{ id: string }> {
    const stripe = this.client();
    try {
      // Transfer platform → connected account; the seller withdraws via Stripe Express.
      const transfer = await stripe.transfers.create(
        {
          amount: toFils(input.amountAed),
          currency: 'aed',
          destination: input.stripeAccountId,
          transfer_group: input.reference,
        },
        { idempotencyKey: input.reference },
      );
      return { id: transfer.id };
    } catch (err) {
      return this.failTransfer('transfers.create', err);
    }
  }

  async findPayout(reference: string): Promise<{ id: string } | null> {
    const stripe = this.client();
    try {
      const found = await stripe.transfers.list({
        transfer_group: reference,
        limit: 1,
      });
      return found.data[0] ? { id: found.data[0].id } : null;
    } catch (err) {
      return this.fail('transfers.list', err);
    }
  }

  constructWebhookEvent(
    rawBody: Buffer | string,
    signature: string | undefined,
  ): ConstructedWebhookEvent {
    const stripe = this.client();
    // Never fall back to trusting an unsigned payload: anyone could forge "payment succeeded".
    if (!this.webhookSecret) throw new PaymentNotConfiguredException();
    if (!signature) throw new PaymentWebhookInvalidException('Missing Stripe-Signature header');

    try {
      const event = stripe.webhooks.constructEvent(rawBody, signature, this.webhookSecret);
      return {
        id: event.id,
        type: event.type,
        data: { object: event.data.object as unknown as Record<string, unknown> },
      };
    } catch {
      throw new PaymentWebhookInvalidException('Invalid Stripe webhook signature');
    }
  }
}

/** Maps a Stripe Checkout Session object (API response or webhook payload) to our neutral shape. */
export function toSessionState(raw: Record<string, unknown>): CheckoutSessionState {
  const intent = raw.payment_intent;
  const metadata = (raw.metadata ?? {}) as Record<string, string | undefined>;
  const expires = typeof raw.expires_at === 'number' ? new Date(raw.expires_at * 1000) : null;
  return {
    id: String(raw.id ?? ''),
    status: (raw.status as CheckoutSessionState['status']) ?? 'open',
    paymentStatus: (raw.payment_status as CheckoutSessionState['paymentStatus']) ?? 'unpaid',
    url: typeof raw.url === 'string' ? raw.url : null,
    expiresAt: expires,
    paymentIntentId:
      typeof intent === 'string' ? intent : ((intent as { id?: string } | null)?.id ?? null),
    amountTotalFils: typeof raw.amount_total === 'number' ? raw.amount_total : null,
    currency: typeof raw.currency === 'string' ? raw.currency.toLowerCase() : null,
    orderId:
      (typeof raw.client_reference_id === 'string' ? raw.client_reference_id : null) ??
      metadata.orderId ??
      null,
  };
}
