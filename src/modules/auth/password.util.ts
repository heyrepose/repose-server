import { registerDecorator, ValidationOptions } from 'class-validator';

export const PASSWORD_MIN_LENGTH = 8;
/** bcrypt silently truncates beyond 72 bytes, so cap it. */
export const PASSWORD_MAX_BYTES = 72;
export const PASSWORD_POLICY_MESSAGE =
  'Password must be 8–72 characters and include at least one letter and one number';

const COMMON_PASSWORDS = new Set([
  'password1',
  'password123',
  'password1234',
  'passw0rd',
  'qwerty123',
  'qwertyuiop1',
  'abc12345',
  'abcd1234',
  'iloveyou1',
  'welcome1',
  'welcome123',
  'admin123',
  'letmein123',
  '12345678a',
  'a1234567',
  'a12345678',
  'test1234',
]);

export function isAcceptablePassword(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  if (value.length < PASSWORD_MIN_LENGTH) return false;
  if (Buffer.byteLength(value, 'utf8') > PASSWORD_MAX_BYTES) return false;
  if (!/[A-Za-z]/.test(value) || !/\d/.test(value)) return false;
  if (COMMON_PASSWORDS.has(value.toLowerCase())) return false;
  return true;
}

/** class-validator decorator: enforces the password policy on new passwords only. */
export function IsAcceptablePassword(options?: ValidationOptions) {
  return (object: object, propertyName: string): void => {
    registerDecorator({
      name: 'isAcceptablePassword',
      target: object.constructor,
      propertyName,
      options: { message: PASSWORD_POLICY_MESSAGE, ...options },
      validator: {
        validate: (value: unknown) => isAcceptablePassword(value),
      },
    });
  };
}
