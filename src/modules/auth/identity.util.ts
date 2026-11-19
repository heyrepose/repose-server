/** Canonical forms for identifiers so "Amara@X.com" and "amara@x.com" are one account. */

export function normalizeEmail(raw: string): string {
  return raw.trim().toLowerCase();
}

/** Strips spaces, dashes, dots and parentheses; keeps a single leading "+". */
export function normalizePhone(raw: string): string {
  const trimmed = raw.trim();
  const plus = trimmed.startsWith('+') ? '+' : '';
  return plus + trimmed.replace(/[^\d]/g, '');
}

export type Identifier =
  | { kind: 'email'; value: string }
  | { kind: 'phone'; value: string };

/** Login / reset identifiers are either an email (contains "@") or a phone number. */
export function classifyIdentifier(raw: string): Identifier {
  const trimmed = raw.trim();
  return trimmed.includes('@')
    ? { kind: 'email', value: normalizeEmail(trimmed) }
    : { kind: 'phone', value: normalizePhone(trimmed) };
}

/** "+971501234567" -> "+971•••••4567" (used in messages that must not echo the full number). */
export function maskPhone(phone: string): string {
  if (phone.length <= 6) return phone;
  return `${phone.slice(0, 4)}${'•'.repeat(phone.length - 8)}${phone.slice(-4)}`;
}
