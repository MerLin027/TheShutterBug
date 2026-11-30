/**
 * Fixed-window rate limiting, in memory (Phase D3).
 *
 * In memory is enough here: the API runs as ONE Render instance, so every
 * request for a key lands in the same Map. (Behind several instances this
 * would need a shared store.) A restart resets these per-address counts,
 * which errs on the side of the visitor; the account-wide sign-in limit
 * below is kept in MongoDB, so it does not reset.
 *
 * Keyed on the visitor's address (clientIp below).
 */

import crypto from 'node:crypto';
import SignInFailure, { SIGN_IN_FAILURE_WINDOW_MS } from '../models/SignInFailure.js';

function sameKey(given, expected) {
  const a = Buffer.from(String(given));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * The visitor's address.
 *
 * Since audit F2 (2026-11-22) the browser reaches this API through the
 * site's own domain: Vercel proxies /api/* here, so CF-Connecting-IP is
 * Vercel's address, not the visitor's. For the per-visitor limited routes
 * the site's proxy (src/proxy.ts) adds the visitor's address together with
 * PROXY_KEY, a secret set in both dashboards. That address is trusted only
 * when the key matches, so someone calling Render directly can't pick their
 * own address to dodge a limit.
 *
 * Otherwise: CF-Connecting-IP (Render sits behind Cloudflare, which sets it
 * and overwrites any value a client sends), then req.ip (local runs).
 */
export function clientIp(req) {
  const key = process.env.PROXY_KEY;
  const given = req.headers['x-sb-proxy-key'];
  const visitor = req.headers['x-sb-visitor-ip'];
  if (key && typeof given === 'string' && typeof visitor === 'string' && visitor.length > 0 && visitor.length <= 64) {
    if (sameKey(given, key)) return visitor.trim();
  }
  const cf = req.headers['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.length > 0 && cf.length <= 64) return cf.trim();
  return req.ip || 'unknown';
}

/**
 * The key a limit is counted under: the address, but an IPv6 address by its
 * /64 network. One connection is usually handed a whole /64, so counting
 * each address separately gave it billions of fresh limits (security audit
 * 2026-11-30, fix #4). IPv4, and anything that doesn't parse, is used as is.
 */
export function limitKey(ip) {
  let v = String(ip).trim().replace(/%.*$/, ''); // drop a zone id (fe80::1%eth0)
  if (!v.includes(':')) return v;
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(v)) return v.slice(7); // IPv4-mapped
  const halves = v.split('::');
  if (halves.length > 2) return v;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - tail.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return v;
  const groups = [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail];
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/i.test(g))) return v;
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

export function rateLimit({ name, windowMs, max, message }) {
  const hits = new Map(); // key -> { count, resetAt }

  // Drop expired windows now and then, so the Map can't grow without bound.
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits) if (entry.resetAt <= now) hits.delete(key);
  }, Math.min(windowMs, 10 * 60 * 1000));
  sweep.unref();

  return function limiter(req, res, next) {
    const now = Date.now();
    const key = limitKey(clientIp(req));
    let entry = hits.get(key);
    if (!entry || entry.resetAt <= now) {
      entry = { count: 0, resetAt: now + windowMs };
      hits.set(key, entry);
    }
    entry.count += 1;

    res.setHeader('RateLimit-Limit', String(max));
    res.setHeader('RateLimit-Remaining', String(Math.max(0, max - entry.count)));

    if (entry.count > max) {
      const retryAfter = Math.ceil((entry.resetAt - now) / 1000);
      res.setHeader('Retry-After', String(retryAfter));
      console.warn(`[rate-limit] ${name}: ${key} over ${max} per ${windowMs / 1000}s`);
      return res.status(429).json({ message });
    }
    next();
  };
}

/** Sign-in: 5 attempts per 15 minutes per address. */
export const loginLimiter = rateLimit({
  name: 'login',
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many sign-in attempts. Please wait 15 minutes and try again.',
});

/** Contact form: 5 messages per hour per address. */
export const contactLimiter = rateLimit({
  name: 'contact',
  windowMs: 60 * 60 * 1000,
  max: 5,
  message: 'Too many messages from this connection. Please try again in an hour.',
});

/**
 * Failed sign-ins across ALL addresses (there is one admin account). The
 * per-address limit can be spread across many addresses; this can't. After
 * ACCOUNT_FAILURES_MAX wrong passwords within an hour, sign-in pauses until
 * the hour since the first of them has passed. A correct password does not
 * clear it early: that would let a guesser learn when they had hit it.
 *
 * - The count lives in MongoDB (models/SignInFailure.js), not in this
 *   process, so a restart or a free-tier sleep no longer resets it
 *   (security audit 2026-11-30, fix #3).
 * - The pause does not apply to a browser the owner has already signed in
 *   on (its __Host-sb_device cookie; routes/auth.js). Anyone could keep the
 *   pause on with one failure every few minutes, which used to lock the
 *   owner out for as long as they liked (fix #2). Guessers still get only
 *   ACCOUNT_FAILURES_MAX tries an hour in total.
 */
export const ACCOUNT_FAILURES_MAX = 20;

export async function accountLocked(now = Date.now()) {
  const recent = await SignInFailure.countDocuments({ at: { $gt: new Date(now - SIGN_IN_FAILURE_WINDOW_MS) } });
  return recent >= ACCOUNT_FAILURES_MAX;
}

export async function recordFailedSignIn(now = Date.now()) {
  await SignInFailure.create({ at: new Date(now) });
  const recent = await SignInFailure.countDocuments({ at: { $gt: new Date(now - SIGN_IN_FAILURE_WINDOW_MS) } });
  if (recent === ACCOUNT_FAILURES_MAX) {
    console.warn(`[rate-limit] ${ACCOUNT_FAILURES_MAX} failed sign-ins within an hour; sign-in paused`);
  }
}

/** Changing the sign-in email or password: 5 attempts per 15 minutes. */
export const credentialsLimiter = rateLimit({
  name: 'credentials',
  windowMs: 15 * 60 * 1000,
  max: 5,
  message: 'Too many attempts. Please wait 15 minutes and try again.',
});
