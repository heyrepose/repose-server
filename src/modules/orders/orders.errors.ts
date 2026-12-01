import { DomainException } from '../../common/errors/domain-exception';

export class OrderNotFoundException extends DomainException {
  constructor() {
    super('ORDER_NOT_FOUND', 'Order not found', 404);
  }
}

export class OrderForbiddenException extends DomainException {
  constructor() {
    super('ORDER_FORBIDDEN', 'You are not a party to this order', 403);
  }
}

export class OrderInvalidTransitionException extends DomainException {
  constructor(from: string, to: string) {
    super(
      'ORDER_INVALID_TRANSITION',
      `Cannot transition order from ${from} to ${to}`,
      422,
      { from, to },
    );
  }
}

export class OrderNotCancellableException extends DomainException {
  constructor() {
    super(
      'ORDER_NOT_CANCELLABLE',
      'Order can only be cancelled while PENDING_PAYMENT',
      409,
    );
  }
}

export class OrderNotShippableException extends DomainException {
  constructor() {
    super('ORDER_NOT_SHIPPABLE', 'Order cannot be marked as shipped', 422);
  }
}

export class DisputeNotOpenException extends DomainException {
  constructor() {
    super('DISPUTE_NOT_OPEN', 'This order has no open dispute', 409);
  }
}

export class DisputeAlreadyDecidedException extends DomainException {
  constructor() {
    super(
      'DISPUTE_ALREADY_DECIDED',
      'A different decision is already in progress for this dispute',
      409,
    );
  }
}

export class DisputePaymentUnavailableException extends DomainException {
  constructor() {
    super(
      'DISPUTE_PAYMENT_UNAVAILABLE',
      'There is no held payment to settle for this order',
      409,
    );
  }
}

export class DisputeSellerAlreadyPaidException extends DomainException {
  constructor() {
    super(
      'DISPUTE_SELLER_ALREADY_PAID',
      'The seller has already been credited for this order, so it cannot be refunded here',
      409,
    );
  }
}
