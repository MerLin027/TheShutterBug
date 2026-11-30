/**
 * The rule for a new admin password, in one place: the Studio's
 * "change password" (routes/auth.js) and the first-admin script
 * (scripts/seedAdmin.js) both use it. seedAdmin used to accept any password
 * at all (hardening, 2026-11-30).
 *
 * Length is what matters (NIST SP 800-63B). bcrypt reads only the first 72
 * bytes and silently ignores the rest, so a longer passphrase would really be
 * just its first 72 bytes: refuse it rather than pretend.
 */
export const PASSWORD_MIN = 12;
export const BCRYPT_MAX_BYTES = 72;

/** Why `password` can't be used for the account `email`, or null if it can. */
export function passwordProblem(password, email) {
  if (typeof password !== 'string' || password.length < PASSWORD_MIN) {
    return `The new password must be at least ${PASSWORD_MIN} characters`;
  }
  // Bytes, not characters: an accented letter or emoji is 2–4.
  if (Buffer.byteLength(password, 'utf8') > BCRYPT_MAX_BYTES) {
    return `The new password must be ${BCRYPT_MAX_BYTES} characters or fewer`;
  }
  const name = String(email || '').split('@')[0].toLowerCase();
  if (name.length >= 4 && password.toLowerCase().includes(name)) {
    return "The new password can't contain your email name";
  }
  return null;
}
