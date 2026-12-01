import { Decimal } from '@prisma/client/runtime/library';

export const PAYMENT_PROVIDER = Symbol('PAYMENT_PROVIDER');

export interface CheckoutLineItem {
  name: string;
  amountAed: Decimal;
  imageUrl?: string | null;
}

export interface CreateCheckoutSessionInput {
  orderId: string;
  items: CheckoutLineItem[];
  customerEmail?: string | null;
  successUrl: string;
  cancelUrl: string;
  /**
   * When the hosted page stops accepting payment (Stripe: 30 min – 24 h from now). Must be
   * identical across calls that share an `idempotencyKey` — Stripe rejects a reused key whose
   * parameters differ — so callers derive it deterministically, not from the wall clock.
   */
  expiresAt: Date;
  idempotencyKey: string;
}

export interface CheckoutSessionResult {
  sessionId: string;
  url: string;
  expiresAt: Date;
}

/** Provider-neutral view of a Checkout Session (from the API or from a webhook payload). */
export interface CheckoutSessionState {
  id: string;
  status: 'open' | 'complete' | 'expired';
  paymentStatus: 'paid' | 'unpaid' | 'no_payment_required';
  url: string | null;
  expiresAt: Date | null;
  paymentIntentId: string | null;
  amountTotalFils: number | null;
  currency: string | null;
  orderId: string | null;
}

export interface CreateConnectOnboardingInput {
  userId: string;
  existingAccountId: string | null;
  returnUrl: string;
  refreshUrl: string;
}

export interface CreateConnectOnboardingResult {
  stripeAccountId: string;
  onboardingUrl: string;
}

export interface CreatePayoutInput {
  stripeAccountId: string;
  amountAed: Decimal;
  /** Our id for this payout. Sending it again can't pay twice. */
  reference: string;
}

export interface ConstructedWebhookEvent {
  id: string;
  type: string;
  data: { object: Record<string, unknown> };
}

export interface PaymentProvider {
  createCheckoutSession(input: CreateCheckoutSessionInput): Promise<CheckoutSessionResult>;
  retrieveCheckoutSession(sessionId: string): Promise<CheckoutSessionState>;
  expireCheckoutSession(sessionId: string): Promise<void>;
  refundPaymentIntent(paymentIntentId: string, idempotencyKey: string): Promise<void>;
  createConnectOnboardingLink(
    input: CreateConnectOnboardingInput,
  ): Promise<CreateConnectOnboardingResult>;
  createPayout(input: CreatePayoutInput): Promise<{ id: string }>;
  /** The payout made for a reference, or null if the provider has none. */
  findPayout(reference: string): Promise<{ id: string } | null>;
  /** Verifies the Stripe-Signature header; always — there is no unsigned/mock path. */
  constructWebhookEvent(
    rawBody: Buffer | string,
    signature: string | undefined,
  ): ConstructedWebhookEvent;
}
