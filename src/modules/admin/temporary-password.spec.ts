import { isAcceptablePassword } from '../auth/password.util';
import { temporaryPassword } from './temporary-password';

describe('temporaryPassword', () => {
  it('always meets the password policy and does not repeat', () => {
    const made = Array.from({ length: 200 }, () => temporaryPassword());
    expect(made.every(isAcceptablePassword)).toBe(true);
    expect(new Set(made).size).toBe(made.length);
  });
});
