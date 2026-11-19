import type { CookieOptions, Request } from 'express';
import { OriginNotAllowedException } from './auth.errors';

export const REFRESH_COOKIE = 'repose_rt';
/** Cookie is only sent to auth endpoints. */
export const REFRESH_COOKIE_PATH = '/api/v1/auth';

/**
 * SameSite/Secure are chosen per request:
 * - Web and API on the same site (localhost:4001 → localhost:4000, app.x.ae → api.x.ae
 *   with the same host family) → `Lax`.
 * - Cross-site (Vercel → Railway, or a local web app talking to a tunnel URL) → browsers
 *   drop `Lax` cookies on fetch/XHR, so the refresh call would silently fail and users
 *   would be logged out when the access token expires. That case needs `None; Secure`.
 *
 * `req.secure` is only accurate when Express `trust proxy` is configured (see main.ts).
 */
export function refreshCookieOptions(
  req: Request,
  ttlSeconds: number,
  isProduction: boolean,
): CookieOptions {
  const secure = req.secure || isProduction;
  const crossSite = isCrossSite(req);
  return {
    httpOnly: true,
    secure,
    sameSite: crossSite && secure ? 'none' : 'lax',
    maxAge: ttlSeconds * 1000,
    path: REFRESH_COOKIE_PATH,
  };
}

/** Options for clearing must match the attributes the cookie was set with. */
export function clearCookieOptions(
  req: Request,
  isProduction: boolean,
): CookieOptions {
  const { maxAge: _maxAge, ...rest } = refreshCookieOptions(req, 0, isProduction);
  return rest;
}

function isCrossSite(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return false;
  try {
    return new URL(origin).hostname !== req.hostname;
  } catch {
    return false;
  }
}

/**
 * Cookie-authenticated endpoints (refresh/logout) must only be driven by our own web
 * origins. Browsers always send `Origin` on cross-site POSTs, so an unlisted origin is
 * rejected; requests without `Origin` (mobile, curl) are unaffected.
 */
export function assertTrustedOrigin(req: Request, allowedOrigins: string[]): void {
  const origin = req.headers.origin;
  if (!origin) return;
  const normalized = origin.replace(/\/$/, '');
  if (!allowedOrigins.some((o) => o.replace(/\/$/, '') === normalized)) {
    throw new OriginNotAllowedException();
  }
}
