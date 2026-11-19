import { DomainException } from '../../common/errors/domain-exception';

export class PhoneTakenException extends DomainException {
  constructor() {
    super('AUTH_PHONE_TAKEN', 'Phone number already registered', 409);
  }
}

export class EmailTakenException extends DomainException {
  constructor() {
    super('AUTH_EMAIL_TAKEN', 'Email already registered', 409);
  }
}

export class OtpRateLimitedException extends DomainException {
  constructor() {
    super('AUTH_OTP_RATE_LIMITED', 'Please wait before requesting another code', 429);
  }
}

export class OtpInvalidException extends DomainException {
  constructor() {
    super('AUTH_OTP_INVALID', "OTP code doesn't match", 400);
  }
}

export class OtpExpiredException extends DomainException {
  constructor() {
    super('AUTH_OTP_EXPIRED', 'OTP has expired', 400);
  }
}

export class OtpTooManyAttemptsException extends DomainException {
  constructor() {
    super('AUTH_OTP_TOO_MANY_ATTEMPTS', 'Too many attempts, request a new code', 429);
  }
}

export class InvalidCredentialsException extends DomainException {
  constructor() {
    super('AUTH_INVALID_CREDENTIALS', 'Invalid credentials', 401);
  }
}

export class AccountSuspendedException extends DomainException {
  constructor() {
    super('AUTH_ACCOUNT_SUSPENDED', 'Account is suspended', 403);
  }
}

export class PhoneNotVerifiedException extends DomainException {
  constructor(maskedPhone: string) {
    super('AUTH_PHONE_NOT_VERIFIED', 'Verify your phone number to continue', 403, {
      phone: maskedPhone,
    });
  }
}

export class LoginLockedException extends DomainException {
  constructor(retryAfterSeconds: number) {
    super(
      'AUTH_LOGIN_LOCKED',
      'Too many failed attempts. Try again later or reset your password',
      429,
      { retryAfterSeconds },
    );
  }
}

export class ResetInvalidException extends DomainException {
  constructor() {
    super('AUTH_RESET_INVALID', 'Reset code or link is invalid or has expired', 400);
  }
}

export class EmailTokenInvalidException extends DomainException {
  constructor() {
    super('AUTH_EMAIL_TOKEN_INVALID', 'Link is invalid or has expired', 400);
  }
}

export class PasswordNotSetException extends DomainException {
  constructor() {
    super(
      'AUTH_PASSWORD_NOT_SET',
      'This account has no password yet. Use "Forgot password" to set one',
      409,
    );
  }
}

export class PasswordIncorrectException extends DomainException {
  constructor() {
    super('AUTH_PASSWORD_INCORRECT', 'Current password is incorrect', 403);
  }
}

export class SessionNotFoundException extends DomainException {
  constructor() {
    super('AUTH_SESSION_NOT_FOUND', 'Session not found', 404);
  }
}

export class OriginNotAllowedException extends DomainException {
  constructor() {
    super('AUTH_ORIGIN_NOT_ALLOWED', 'Origin not allowed', 403);
  }
}

export class EmailRequiredException extends DomainException {
  constructor() {
    super('AUTH_EMAIL_REQUIRED', 'Add an email address first', 400);
  }
}

export class GoogleNotConfiguredException extends DomainException {
  constructor() {
    super('AUTH_GOOGLE_NOT_CONFIGURED', 'Google sign-in is not available right now', 503);
  }
}

export class GoogleTokenInvalidException extends DomainException {
  constructor() {
    super('AUTH_GOOGLE_INVALID', 'Google sign-in failed. Please try again', 401);
  }
}

export class GoogleEmailUnverifiedException extends DomainException {
  constructor() {
    super('AUTH_GOOGLE_EMAIL_UNVERIFIED', 'Your Google email address is not verified', 401);
  }
}

export class GoogleConflictException extends DomainException {
  constructor() {
    super(
      'AUTH_GOOGLE_CONFLICT',
      'This email is already linked to a different Google account',
      409,
    );
  }
}

export class RefreshInvalidException extends DomainException {
  constructor() {
    super('AUTH_REFRESH_INVALID', 'Refresh token invalid, expired, or reused', 401);
  }
}
