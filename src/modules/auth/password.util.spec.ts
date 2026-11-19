import { isAcceptablePassword } from './password.util';

describe('isAcceptablePassword', () => {
  it('accepts a password with letters and digits', () => {
    expect(isAcceptablePassword('correct-horse-7')).toBe(true);
  });

  it.each([
    ['too short', 'abc123'],
    ['no digit', 'onlyletters'],
    ['no letter', '1234567890'],
    ['common', 'Password123'],
    ['over 72 bytes', 'a1'.repeat(40)],
  ])('rejects %s', (_label, value) => {
    expect(isAcceptablePassword(value)).toBe(false);
  });

  it('rejects non-strings', () => {
    expect(isAcceptablePassword(undefined)).toBe(false);
    expect(isAcceptablePassword(12345678)).toBe(false);
  });

  it('counts bytes, not characters, against the bcrypt limit', () => {
    // 30 emoji = 120 bytes but only 60 UTF-16 code units
    expect(isAcceptablePassword('a1' + '😀'.repeat(30))).toBe(false);
  });
});
