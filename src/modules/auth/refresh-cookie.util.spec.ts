import type { Request } from 'express';
import { OriginNotAllowedException } from './auth.errors';
import {
  assertTrustedOrigin,
  clearCookieOptions,
  refreshCookieOptions,
} from './refresh-cookie.util';

const req = (over: Partial<{ origin: string; hostname: string; secure: boolean }>): Request =>
  ({
    headers: over.origin ? { origin: over.origin } : {},
    hostname: over.hostname ?? 'localhost',
    secure: over.secure ?? false,
  }) as unknown as Request;

describe('refreshCookieOptions', () => {
  it('uses Lax on the same host (localhost web → localhost API)', () => {
    const o = refreshCookieOptions(
      req({ origin: 'http://localhost:4001', hostname: 'localhost' }),
      60,
      false,
    );
    expect(o.sameSite).toBe('lax');
    expect(o.secure).toBe(false);
    expect(o.httpOnly).toBe(true);
    expect(o.maxAge).toBe(60_000);
  });

  it('uses None+Secure when a browser on another host calls an https API (tunnel / Vercel→Railway)', () => {
    const o = refreshCookieOptions(
      req({
        origin: 'http://localhost:4001',
        hostname: 'abc.trycloudflare.com',
        secure: true,
      }),
      60,
      false,
    );
    expect(o.sameSite).toBe('none');
    expect(o.secure).toBe(true);
  });

  it('falls back to Lax when cross-site but the connection is not secure (None requires Secure)', () => {
    const o = refreshCookieOptions(
      req({ origin: 'http://localhost:4001', hostname: 'api.local', secure: false }),
      60,
      false,
    );
    expect(o.sameSite).toBe('lax');
  });

  it('forces Secure in production even if the proxy hides the scheme', () => {
    const o = refreshCookieOptions(req({ secure: false }), 60, true);
    expect(o.secure).toBe(true);
  });

  it('non-browser clients (no Origin) are never treated as cross-site', () => {
    const o = refreshCookieOptions(req({ hostname: 'api.example.com', secure: true }), 60, true);
    expect(o.sameSite).toBe('lax');
  });

  it('clear options match the set options minus maxAge', () => {
    const r = req({ origin: 'https://app.x.ae', hostname: 'api.y.com', secure: true });
    const set = refreshCookieOptions(r, 60, true);
    const clear = clearCookieOptions(r, true);
    expect(clear.sameSite).toBe(set.sameSite);
    expect(clear.secure).toBe(set.secure);
    expect(clear.path).toBe(set.path);
    expect(clear.maxAge).toBeUndefined();
  });
});

describe('assertTrustedOrigin', () => {
  const allowed = ['http://localhost:4001', 'https://app.repose.ae/'];

  it('allows listed origins (trailing slash tolerant)', () => {
    expect(() => assertTrustedOrigin(req({ origin: 'https://app.repose.ae' }), allowed)).not.toThrow();
    expect(() => assertTrustedOrigin(req({ origin: 'http://localhost:4001' }), allowed)).not.toThrow();
  });

  it('allows requests with no Origin header (mobile / server-to-server)', () => {
    expect(() => assertTrustedOrigin(req({}), allowed)).not.toThrow();
  });

  it('rejects an unlisted origin', () => {
    expect(() => assertTrustedOrigin(req({ origin: 'https://evil.example' }), allowed)).toThrow(
      OriginNotAllowedException,
    );
  });
});
