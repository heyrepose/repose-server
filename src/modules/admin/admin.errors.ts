import { DomainException } from '../../common/errors/domain-exception';

export class AdminListingNotFoundException extends DomainException {
  constructor() {
    super('ADMIN_LISTING_NOT_FOUND', 'Listing not found', 404);
  }
}

export class AdminCategoryNotFoundException extends DomainException {
  constructor() {
    super('ADMIN_CATEGORY_NOT_FOUND', 'Category not found', 404);
  }
}

export class AdminUserNotFoundException extends DomainException {
  constructor() {
    super('ADMIN_USER_NOT_FOUND', 'User not found', 404);
  }
}

export class AdminUserProtectedException extends DomainException {
  constructor() {
    super(
      'ADMIN_USER_PROTECTED',
      'Admin accounts cannot be suspended or banned here',
      403,
    );
  }
}

export class AdminListingNotModeratableException extends DomainException {
  constructor() {
    super(
      'ADMIN_LISTING_NOT_MODERATABLE',
      'This listing cannot be moderated to that status',
      409,
    );
  }
}
