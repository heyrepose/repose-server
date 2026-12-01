import { DomainException } from '../../common/errors/domain-exception';

export class PaymentNotConfiguredException extends DomainException {
  constructor() {
    super(
      'PAYMENT_NOT_CONFIGURED',
      'Payments are not available right now',
      503,
    );
  }
}

export class PaymentProviderException extends DomainException {
  constructor() {
    super(
      'PAYMENT_PROVIDER_ERROR',
      'The payment provider could not process this request. Please try again',
      502,
    );
  }
}

export class PaymentWebhookInvalidException extends DomainException {
  constructor(message = 'Invalid Stripe webhook') {
    super('PAYMENT_WEBHOOK_INVALID', message, 400);
  }
}

export class PaymentNotFoundException extends DomainException {
  constructor() {
    super('PAYMENT_NOT_FOUND', 'Payment not found for this order', 404);
  }
}

export class PaymentForbiddenException extends DomainException {
  constructor() {
    super('PAYMENT_FORBIDDEN', 'You are not the buyer of this order', 403);
  }
}

export class PaymentOrderNotPendingException extends DomainException {
  constructor() {
    super(
      'PAYMENT_ORDER_NOT_PENDING',
      'Order is not awaiting payment',
      409,
    );
  }
}

export class PaymentAmountMismatchException extends DomainException {
  constructor() {
    super(
      'PAYMENT_AMOUNT_MISMATCH',
      'Order total does not match its items',
      500,
    );
  }
}

/**
 * The provider definitely refused: nothing happened and no money moved. Any other
 * provider error leaves the outcome unknown.
 */
export class PaymentRejectedException extends DomainException {
  constructor() {
    super(
      'PAYMENT_REJECTED',
      'The payment provider refused this request',
      502,
    );
  }
}
