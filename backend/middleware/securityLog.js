import { clientIp } from './rateLimit.js';

/**
 * One line per security event, in the Render log (2026-11-22 audit; OWASP
 * A09 Logging & Alerting Failures). JSON so it can be searched: filter the
 * Render log for `"security"`.
 *
 * Fields: time, event, the visitor's address, and an outcome/reason. Never
 * a password, code, token or the email someone typed (a password typed
 * into the email box would land in the log).
 *
 * Events: login.succeeded, login.failed, login.paused,
 * login.paused.known_device, session.rejected, credentials.changed,
 * credentials.failed, credentials.locked, logout, logout.everywhere,
 * cross_site.blocked.
 */
export function securityEvent(req, event, details = {}) {
  // details first, so a caller can never overwrite the fixed fields (a
  // `details.ip` or `details.event` would otherwise replace the real ones).
  console.warn(
    JSON.stringify({
      ...details,
      security: true,
      time: new Date().toISOString(),
      event,
      ip: clientIp(req),
    })
  );
}
