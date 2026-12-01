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

export class AdminListingNotModeratableException extends DomainException {
  constructor() {
    super(
      'ADMIN_LISTING_NOT_MODERATABLE',
      'This listing cannot be moderated to that status',
      409,
    );
  }
}

export class AdminDateRangeException extends DomainException {
  constructor() {
    super(
      'ADMIN_INVALID_DATE_RANGE',
      'Choose a start date on or before the end date, at most a year apart',
      422,
    );
  }
}

export class StaffNotFoundException extends DomainException {
  constructor() {
    super(
      'STAFF_NOT_FOUND',
      'Staff member not found',
      404,
    );
  }
}

export class StaffEmailTakenException extends DomainException {
  constructor() {
    super(
      'STAFF_EMAIL_TAKEN',
      'A staff account already uses this email',
      409,
    );
  }
}

export class StaffSelfChangeException extends DomainException {
  constructor() {
    super(
      'STAFF_SELF_CHANGE',
      'Ask another Super Admin to change your own access',
      409,
    );
  }
}

export class LastSuperAdminException extends DomainException {
  constructor() {
    super(
      'STAFF_LAST_SUPER_ADMIN',
      'At least one active Super Admin must remain',
      409,
    );
  }
}

export class StaffDeactivatedException extends DomainException {
  constructor() {
    super(
      'STAFF_DEACTIVATED',
      'This staff account is deactivated',
      403,
    );
  }
}

export class StaffPasswordChangeRequiredException extends DomainException {
  constructor() {
    super(
      'STAFF_PASSWORD_CHANGE_REQUIRED',
      'Change your temporary password first',
      403,
    );
  }
}

export class StaffPasswordReusedException extends DomainException {
  constructor() {
    super(
      'STAFF_PASSWORD_REUSED',
      'Choose a password different from the current one',
      422,
    );
  }
}

export class RoleNotFoundException extends DomainException {
  constructor() {
    super(
      'ROLE_NOT_FOUND',
      'Role not found',
      404,
    );
  }
}

export class RoleNameTakenException extends DomainException {
  constructor() {
    super(
      'ROLE_NAME_TAKEN',
      'A role with this name already exists',
      409,
    );
  }
}

export class RoleInUseException extends DomainException {
  constructor() {
    super(
      'ROLE_IN_USE',
      'Move its staff to another role before deleting it',
      409,
    );
  }
}

export class SystemRoleException extends DomainException {
  constructor() {
    super(
      'ROLE_SYSTEM',
      'The Super Admin role cannot be changed',
      409,
    );
  }
}
