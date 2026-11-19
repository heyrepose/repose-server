import { DomainException } from '../../common/errors/domain-exception';

export class UserNotFoundException extends DomainException {
  constructor() {
    super('USER_NOT_FOUND', 'User not found', 404);
  }
}

export type DeletionBlocker = 'OPEN_ORDERS' | 'WALLET_BALANCE';

export class AccountDeletionBlockedException extends DomainException {
  constructor(reasons: DeletionBlocker[]) {
    super(
      'USER_DELETE_BLOCKED',
      'Finish open orders and withdraw your wallet balance before deleting your account',
      409,
      { reasons },
    );
  }
}

export class ReauthRequiredException extends DomainException {
  constructor() {
    super(
      'USER_REAUTH_REQUIRED',
      'Confirm with your password (or a login code if your account has no password)',
      400,
    );
  }
}

export class UsernameTakenException extends DomainException {
  constructor() {
    super('USER_USERNAME_TAKEN', 'Username is already taken', 409);
  }
}

export class UsernameInvalidException extends DomainException {
  constructor() {
    super(
      'USER_USERNAME_INVALID',
      'Username must be 3-30 chars: lowercase letters, digits, dot or underscore, not starting/ending with a separator',
      400,
    );
  }
}
