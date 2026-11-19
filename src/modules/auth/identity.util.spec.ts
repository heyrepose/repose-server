import { classifyIdentifier, maskPhone, normalizeEmail, normalizePhone } from './identity.util';

describe('identity utils', () => {
  it('lowercases and trims emails', () => {
    expect(normalizeEmail('  Amara@Repose.AE ')).toBe('amara@repose.ae');
  });

  it('strips formatting from phone numbers but keeps the leading +', () => {
    expect(normalizePhone('+971 50-123 (4567)')).toBe('+971501234567');
    expect(normalizePhone('0501234567')).toBe('0501234567');
  });

  it('classifies identifiers by presence of "@"', () => {
    expect(classifyIdentifier(' Khalid@Repose.ae ')).toEqual({
      kind: 'email',
      value: 'khalid@repose.ae',
    });
    expect(classifyIdentifier('+971 50 123 4567')).toEqual({
      kind: 'phone',
      value: '+971501234567',
    });
  });

  it('masks the middle of a phone number', () => {
    expect(maskPhone('+971501234567')).toBe('+971•••••4567');
    expect(maskPhone('12345')).toBe('12345');
  });
});
