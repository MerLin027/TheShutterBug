import mongoose from 'mongoose';

/**
 * One failed sign-in, kept for an hour (security audit 2026-11-30, fix #3).
 *
 * The account-wide limit (middleware/rateLimit.js) used to count these in
 * process memory, so it started from zero every time the Render instance
 * slept and woke, redeployed or restarted: anyone could wait 15 quiet
 * minutes and get a fresh 20 guesses. In MongoDB the count survives a
 * restart. The TTL index deletes rows after the window; the query also
 * filters by time, since TTL cleanup runs only about once a minute.
 *
 * Nothing about the attempt is stored: no email, no password, no address.
 */
export const SIGN_IN_FAILURE_WINDOW_MS = 60 * 60 * 1000;

const signInFailureSchema = new mongoose.Schema({
  at: { type: Date, required: true },
});

signInFailureSchema.index({ at: 1 }, { expireAfterSeconds: SIGN_IN_FAILURE_WINDOW_MS / 1000 });

export default mongoose.model('SignInFailure', signInFailureSchema);
