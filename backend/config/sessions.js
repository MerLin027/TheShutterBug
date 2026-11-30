import crypto from 'node:crypto';

/**
 * Studio sessions (2026-11-22; OWASP session management, audit F1 + F3).
 *
 * A token is a 7-day JWT (routes/auth.js), but it is only honoured while the
 * session it names exists on the account and has been used within the last
 * day (middleware/auth.js):
 *
 * - "Sign out" deletes the session, so the token is dead at once. It used
 *   to stay valid for up to 7 days after signing out.
 * - A session unused for SESSION_IDLE_MS ends by itself; using the Studio
 *   keeps it alive, up to the token's 7 days.
 * - "Sign out everywhere" or a password/email change ends every other
 *   session.
 */

// ── The cookie (audit F2) ──────────────────────────────────────────────────
//
// The browser reaches the API through the site's own domain (next.config.ts
// rewrites /api/* to Render), so this cookie is first-party to the site.
// - __Host- prefix: the browser only accepts it with Secure, Path=/ and no
//   Domain, so no other host (or subdomain) can set or overwrite it.
// - HttpOnly: page scripts can't read it, so an injected script can't steal
//   the session (it sat in localStorage before).
// - SameSite=Strict: never sent on a request another site starts (CSRF);
//   server.js also refuses any state-changing request from another origin.
// Browsers accept Secure cookies on http://localhost, so local runs work.

export const SESSION_COOKIE = '__Host-sb_session';
/** The JWT's lifetime; the cookie lives as long. */
export const TOKEN_LIFETIME = '7d';

export function setSessionCookie(res, token) {
  res.cookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: '/',
    maxAge: SESSION_MAX_MS,
  });
}

export function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, { httpOnly: true, secure: true, sameSite: 'strict', path: '/' });
}

/** A cookie's value, or null. No cookie-parser dependency needed. */
function readCookie(req, name) {
  const header = req.headers.cookie;
  if (typeof header !== 'string' || header.length > 8192) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i === -1) continue;
    if (part.slice(0, i).trim() === name) {
      const value = part.slice(i + 1).trim();
      return value && value.length <= 4096 ? value : null;
    }
  }
  return null;
}

/** The session cookie's value, or null. */
export function readSessionCookie(req) {
  return readCookie(req, SESSION_COOKIE);
}

// ── Known devices (security audit 2026-11-30, fix #2) ──────────────────────
//
// Each successful sign-in marks that browser as one the owner uses: a
// random token in its own __Host- cookie, stored on the account only as a
// SHA-256 hash. While sign-in is paused for too many failures
// (middleware/rateLimit.js), a known browser may still try the password, so
// a stranger who keeps the pause on can't lock the owner out. It grants
// nothing else: the password is still required, and the per-address limit
// still applies. A device that fails DEVICE_MAX_FAILURES times in a row is
// forgotten; a password/email change or "Sign out everywhere" forgets all.
// Same flags as the session cookie, so no script or other site can use it.

export const DEVICE_COOKIE = '__Host-sb_device';
/** How long a browser stays known without signing in again. */
export const DEVICE_MAX_MS = 180 * 24 * 60 * 60 * 1000;
export const MAX_DEVICES = 10;
export const DEVICE_MAX_FAILURES = 5;

export function hashDeviceToken(token) {
  return crypto.createHash('sha256').update(token).digest('base64url');
}

/** A new device token (for the cookie) and its hash (for the account). */
export function newDevice() {
  const token = crypto.randomBytes(32).toString('base64url');
  const now = new Date();
  return { token, device: { hash: hashDeviceToken(token), createdAt: now, lastUsed: now, failures: 0 } };
}

/** The hash of this browser's device token, or null. */
export function readDeviceHash(req) {
  const token = readCookie(req, DEVICE_COOKIE);
  return token && /^[A-Za-z0-9_-]{43}$/.test(token) ? hashDeviceToken(token) : null;
}

export function setDeviceCookie(res, token) {
  res.cookie(DEVICE_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'strict',
    path: '/',
    maxAge: DEVICE_MAX_MS,
  });
}

export function clearDeviceCookie(res) {
  res.clearCookie(DEVICE_COOKIE, { httpOnly: true, secure: true, sameSite: 'strict', path: '/' });
}

/** A session unused this long is over. */
export const SESSION_IDLE_MS = 24 * 60 * 60 * 1000;
/** The token's own lifetime: no session outlives it. */
export const SESSION_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** lastSeen is written at most this often (one DB write per 5 min of use). */
export const SEEN_WRITE_INTERVAL_MS = 5 * 60 * 1000;
/** Browsers signed in at once; the oldest is dropped beyond this. */
export const MAX_SESSIONS = 10;

/** A new session entry (routes/auth.js stores it). */
export function newSession(now = Date.now()) {
  return { sid: crypto.randomBytes(16).toString('base64url'), createdAt: new Date(now), lastSeen: new Date(now) };
}

/**
 * A `$pull` condition matching sessions that have ended (idle too long or
 * past the token's lifetime), so they can be pruned in the database without
 * rewriting the array.
 */
export function endedSessions(now = Date.now()) {
  return {
    $or: [
      { lastSeen: { $lt: new Date(now - SESSION_IDLE_MS) } },
      { createdAt: { $lt: new Date(now - SESSION_MAX_MS) } },
    ],
  };
}
