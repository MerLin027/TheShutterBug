import express from 'express';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import AdminUser from '../models/AdminUser.js';
import { protect } from '../middleware/auth.js';
import { loginLimiter, credentialsLimiter, accountLocked, recordFailedSignIn } from '../middleware/rateLimit.js';
import { securityEvent } from '../middleware/securityLog.js';
import { EMAIL_REGEX } from '../models/Contact.js';
import {
  newSession,
  endedSessions,
  setSessionCookie,
  clearSessionCookie,
  TOKEN_LIFETIME,
  MAX_SESSIONS,
  newDevice,
  readDeviceHash,
  setDeviceCookie,
  clearDeviceCookie,
  DEVICE_MAX_MS,
  MAX_DEVICES,
  DEVICE_MAX_FAILURES,
  SESSION_IDLE_MS,
  SESSION_MAX_MS,
} from '../config/sessions.js';
import { passwordProblem } from '../config/passwordPolicy.js';

const router = express.Router({ caseSensitive: true }); // see server.js

// Every answer here is about a session (it sets, reads or clears the cookie),
// so none may be cached (S2, as in middleware/auth.js).
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, private');
  next();
});

// The session is a JWT in an httpOnly, Secure, SameSite=Strict cookie
// (audit F2, 2026-11-22; config/sessions.js). It used to be returned in the
// response body and kept in localStorage, where any script on the page could
// read it. No response carries the token now.
//
// HS256 is pinned on both sides (here and in middleware/auth.js) so a token
// can't name a different algorithm. `v` is the account's tokenVersion at
// issue time (models/AdminUser.js); `sid` names the session, which signing
// out deletes.
//
// Starts a session on `user` and sets the cookie; call it last.
//
// - Sign-in adds the session with atomic updates: $pull the ended ones,
//   then $push the new one. It used to rebuild the whole array from the
//   copy read before the (slow) password check and save that, so a
//   "Sign out" landing in between was written back, and the signed-out
//   session worked again (security audit 2026-11-30, fix #5).
// - `only: true` (a credentials change) SAVES the user, with this as its
//   only session. Replacing them all is the point there, and tokenVersion
//   is bumped too, so no other token survives.
async function issueSession(res, user, { only = false } = {}) {
  const session = newSession();
  if (only) {
    user.sessions = [session];
    await user.save();
  } else {
    await AdminUser.updateOne({ _id: user._id }, { $pull: { sessions: endedSessions() } });
    await AdminUser.updateOne(
      { _id: user._id },
      { $push: { sessions: { $each: [session], $slice: -MAX_SESSIONS } } }
    );
  }
  const token = jwt.sign({ id: user._id, v: user.tokenVersion ?? 0, sid: session.sid }, process.env.JWT_SECRET, {
    algorithm: 'HS256',
    expiresIn: TOKEN_LIFETIME,
  });
  setSessionCookie(res, token);
}

// Marks this browser as one the owner signs in on (config/sessions.js), or
// refreshes it if it already is. Called after a correct password.
async function rememberDevice(req, res, user) {
  const hash = readDeviceHash(req);
  if (hash && user.devices?.some((d) => d.hash === hash)) {
    await AdminUser.updateOne(
      { _id: user._id, 'devices.hash': hash },
      { $set: { 'devices.$.lastUsed': new Date(), 'devices.$.failures': 0 } }
    );
    return;
  }
  const { token, device } = newDevice();
  await AdminUser.updateOne(
    { _id: user._id },
    { $pull: { devices: { lastUsed: { $lt: new Date(Date.now() - DEVICE_MAX_MS) } } } }
  );
  await AdminUser.updateOne(
    { _id: user._id },
    { $push: { devices: { $each: [device], $slice: -MAX_DEVICES } } }
  );
  setDeviceCookie(res, token);
}

// A wrong password from a known browser counts against that browser; after
// DEVICE_MAX_FAILURES in a row it is forgotten.
async function deviceFailed(user, hash) {
  await AdminUser.updateOne({ _id: user._id, 'devices.hash': hash }, { $inc: { 'devices.$.failures': 1 } });
  await AdminUser.updateOne(
    { _id: user._id },
    { $pull: { devices: { failures: { $gte: DEVICE_MAX_FAILURES } } } }
  );
}

// A real bcrypt hash of a random string, at the same cost as stored hashes
// (scripts/seedAdmin.js). Compared against when the email matches no
// account, so an unknown email takes as long as a wrong password and the
// response time doesn't reveal which emails exist (D3).
const SALT_ROUNDS = 12;
const DUMMY_HASH = bcrypt.hashSync(Math.random().toString(36), SALT_ROUNDS);

/** Longest input accepted at all (sign-in, current password). The rule for
 *  a NEW password is in config/passwordPolicy.js. */
const PASSWORD_MAX = 200;
/** Wrong current passwords in a row before the session is ended. */
const CURRENT_PASSWORD_TRIES = 5;

// @route   POST /api/auth/login
// @desc    Sign in: sets the session cookie
// @access  Public
router.post('/login', loginLimiter, async (req, res) => {
  const { email, password } = req.body;

  // Reject a malformed body before any DB or bcrypt call.
  //
  // Two things went wrong without this. bcrypt.compare(undefined, hash) throws,
  // so POSTing `{}` answered 500 for what is plainly a 400. And Mongoose strips
  // undefined from a query filter, so findOne({ email: undefined }) degraded to
  // findOne({}) and returned the first admin — the password still had to match,
  // so there was no bypass, but login should not answer for an account the
  // caller never named.
  if (typeof email !== 'string' || typeof password !== 'string' || !email || !password ||
      email.length > 254 || password.length > PASSWORD_MAX) {
    return res.status(400).json({ message: 'Email and password are required' });
  }

  // Stored emails are lowercase and trimmed (models/AdminUser.js); match that,
  // so "Owner@Example.com " is the same account rather than a failure.
  const lookup = email.trim().toLowerCase();
  const deviceHash = readDeviceHash(req);

  let user;
  if (await accountLocked()) {
    // Paused: only a browser the owner has signed in on before may try
    // (middleware/rateLimit.js, config/sessions.js). Everyone else gets the
    // same answer as before, without a database lookup or bcrypt.
    const known = deviceHash && await AdminUser.findOne({
      email: lookup,
      devices: {
        $elemMatch: {
          hash: deviceHash,
          lastUsed: { $gt: new Date(Date.now() - DEVICE_MAX_MS) },
          failures: { $lt: DEVICE_MAX_FAILURES },
        },
      },
    });
    if (!known) {
      securityEvent(req, 'login.paused');
      return res.status(429).json({
        message: 'Too many failed sign-ins. Sign-in is paused; please try again within the hour.',
      });
    }
    securityEvent(req, 'login.paused.known_device');
    user = known;
  } else {
    user = await AdminUser.findOne({ email: lookup });
  }

  // bcrypt runs on every attempt: against the account's hash, or the dummy
  // one when there is no account, so both answers take the same time.
  const passwordOk = await bcrypt.compare(password, user ? user.passwordHash : DUMMY_HASH);

  // One message for both branches, deliberately: distinguishing "no such
  // account" from "wrong password" tells an attacker which emails are real.
  if (!user || !passwordOk) {
    await recordFailedSignIn();
    if (user && deviceHash) await deviceFailed(user, deviceHash);
    securityEvent(req, 'login.failed', { reason: user ? 'wrong password' : 'unknown email' });
    return res.status(401).json({ message: 'Invalid email or password' });
  }

  await rememberDevice(req, res, user);
  await issueSession(res, user);
  securityEvent(req, 'login.succeeded');
  // passwordHash and the token are never included in the response.
  res.json({ email: user.email });
});

// @route   GET /api/auth/me
// @desc    Who is this session for? (200 with the email, or 401)
// @access  Private
//
// The Studio asks this on load to know whether it is signed in (the cookie
// can't be read by script). The revalidatePublicPages Server Action also
// forwards the cookie here and only purges the cache when it passes (D9).
router.get('/me', protect, (req, res) => {
  res.json({ email: req.user.email });
});

// @route   PUT /api/auth/credentials
// @desc    Change the sign-in email and/or password
// @access  Private, and the current password is required
//
// Body: { currentPassword, email?, newPassword? }
//
// - The current password is asked for again even though the caller has a
//   valid session: a browser left unattended must not be enough to take the
//   account over.
// - A wrong current password answers 403, not 401: the Studio treats 401 as
//   "session over" and signs the owner out, which a typo shouldn't do.
// - Any change bumps tokenVersion and keeps only a fresh session for this
//   browser, which signs out every other one.
// - Rate-limited per address, and CURRENT_PASSWORD_TRIES wrong current
//   passwords in a row end this session (hardening, 2026-11-30): someone
//   holding a stolen session could otherwise spread guesses across many
//   addresses for as long as the session lived. It has its own counter on
//   purpose; counting these toward login's global pause would let one
//   session holder pause sign-in for everyone.
router.put('/credentials', credentialsLimiter, protect, async (req, res) => {
  const { currentPassword, email, newPassword } = req.body;

  if (typeof currentPassword !== 'string' || !currentPassword || currentPassword.length > PASSWORD_MAX) {
    return res.status(400).json({ message: 'Enter your current password' });
  }
  if (email !== undefined && typeof email !== 'string') {
    return res.status(400).json({ message: 'Email must be text' });
  }
  if (newPassword !== undefined && typeof newPassword !== 'string') {
    return res.status(400).json({ message: 'The new password must be text' });
  }

  const user = await AdminUser.findById(req.user._id);
  if (!user || !(await bcrypt.compare(currentPassword, user.passwordHash))) {
    const after = await AdminUser.findOneAndUpdate(
      { _id: req.user._id, 'sessions.sid': req.sessionId },
      { $inc: { 'sessions.$.pwFailures': 1 } },
      { returnDocument: 'after', projection: { sessions: 1 } }
    );
    const tries = after?.sessions?.find((s) => s.sid === req.sessionId)?.pwFailures ?? CURRENT_PASSWORD_TRIES;
    if (tries >= CURRENT_PASSWORD_TRIES) {
      await AdminUser.updateOne({ _id: req.user._id }, { $pull: { sessions: { sid: req.sessionId } } });
      clearSessionCookie(res);
      securityEvent(req, 'credentials.locked', { reason: `${tries} wrong current passwords; session ended` });
      return res.status(401).json({ message: 'Too many wrong passwords. You have been signed out; please sign in again.' });
    }
    securityEvent(req, 'credentials.failed', { reason: 'wrong current password' });
    return res.status(403).json({ message: 'Your current password is incorrect' });
  }
  await AdminUser.updateOne(
    { _id: req.user._id, 'sessions.sid': req.sessionId },
    { $set: { 'sessions.$.pwFailures': 0 } }
  );

  const nextEmail = typeof email === 'string' ? email.trim().toLowerCase() : user.email;
  const emailChanged = nextEmail !== user.email;
  const passwordChanged = typeof newPassword === 'string' && newPassword !== '';

  if (!emailChanged && !passwordChanged) {
    return res.status(400).json({ message: 'Nothing to change' });
  }

  if (emailChanged && (nextEmail.length > 254 || !EMAIL_REGEX.test(nextEmail))) {
    return res.status(400).json({ message: 'Please enter a valid email address' });
  }

  if (passwordChanged) {
    const problem = passwordProblem(newPassword, nextEmail); // config/passwordPolicy.js
    if (problem) return res.status(400).json({ message: problem });
    if (await bcrypt.compare(newPassword, user.passwordHash)) {
      return res.status(400).json({ message: 'The new password is the same as the current one' });
    }
    user.passwordHash = await bcrypt.hash(newPassword, SALT_ROUNDS);
  }

  if (emailChanged) user.email = nextEmail;
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  // Forget every other known browser too; this one stays known.
  const { token: deviceToken, device } = newDevice();
  user.devices = [device];

  try {
    await issueSession(res, user, { only: true });
    setDeviceCookie(res, deviceToken);
  } catch (err) {
    if (err?.code === 11000) {
      return res.status(409).json({ message: 'That email is already in use' });
    }
    throw err;
  }

  securityEvent(req, 'credentials.changed', {
    changed: [emailChanged && 'email', passwordChanged && 'password'].filter(Boolean).join(' + '),
  });

  res.json({ email: user.email });
});

// -- Sessions ------------------------------------------------------------------

// @route   GET /api/auth/sessions
// @desc    How many browsers are signed in (for Studio -> Account)
// @access  Private
router.get('/sessions', protect, async (req, res) => {
  // Live sessions only: ended ones can sit in the list until something
  // prunes them, and used to be counted (hardening, 2026-11-30).
  const user = await AdminUser.findById(req.user._id).select('sessions');
  const now = Date.now();
  const live = (user?.sessions ?? []).filter(
    (s) => now - new Date(s.lastSeen).getTime() <= SESSION_IDLE_MS &&
      now - new Date(s.createdAt).getTime() <= SESSION_MAX_MS
  );
  res.json({ count: live.length });
});

// @route   POST /api/auth/logout
// @desc    Sign out: delete this session on the server and clear the cookie
// @access  Private
router.post('/logout', protect, async (req, res) => {
  await AdminUser.updateOne({ _id: req.user._id }, { $pull: { sessions: { sid: req.sessionId } } });
  // Tidy away any sessions that have ended on their own, too.
  await AdminUser.updateOne({ _id: req.user._id }, { $pull: { sessions: endedSessions() } });
  clearSessionCookie(res);
  securityEvent(req, 'logout');
  res.json({ message: 'Signed out' });
});

// @route   POST /api/auth/logout-all
// @desc    Sign out everywhere: every session, this one included. Also
//          forgets every known browser (config/sessions.js), since this is
//          what the owner reaches for when a device may be lost.
// @access  Private
router.post('/logout-all', protect, async (req, res) => {
  await AdminUser.updateOne(
    { _id: req.user._id },
    { $set: { sessions: [], devices: [] }, $inc: { tokenVersion: 1 } }
  );
  clearSessionCookie(res);
  clearDeviceCookie(res);
  securityEvent(req, 'logout.everywhere');
  res.json({ message: 'Signed out everywhere' });
});

// There is deliberately no POST /register route.
//
// It existed as an ungated public endpoint, which meant anyone could mint an
// admin account and a valid 30-day token against the live API. Nothing in the
// frontend ever called it. Admin accounts are created out-of-band instead:
//
//   cd backend && node scripts/seedAdmin.js
//
// That script is idempotent and reads ADMIN_EMAIL / ADMIN_PASSWORD from the
// environment. If a self-serve route is ever needed again it must sit behind
// `protect` (or a one-time setup token), not be open to the internet.

export default router;
