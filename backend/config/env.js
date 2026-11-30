// This MUST be the very first thing that runs before any other import
// resolves module-level code (e.g. cloudinary.config() reading env vars).
// In ESM, imports are hoisted, so we use a side-effect import of this
// file as the first import in server.js.
import dotenv from 'dotenv';
dotenv.config();

// ---------------------------------------------------------------------------
// Fail fast on missing configuration.
//
// MONGODB_URI already failed loudly (connectDB exits), but JWT_SECRET did not:
// unset, jwt.sign throws so login 500s, and jwt.verify throws so EVERY
// protected route answers 401. The symptom — "my token keeps failing" — points
// nowhere near the cause. Better to refuse to boot.
//
// Cloudinary is a warning, not an exit: reads (the whole public site) work
// without it. Only upload and delete need it.
// ---------------------------------------------------------------------------

const REQUIRED = ['MONGODB_URI', 'JWT_SECRET'];
const missing = REQUIRED.filter((key) => !process.env[key]);

if (missing.length > 0) {
  console.error(
    `Missing required environment variable(s): ${missing.join(', ')}. ` +
      'Set them in backend/.env locally, or in the Render dashboard in production ' +
      '— Render does not read any file in this repo. Refusing to start.'
  );
  process.exit(1);
}

// JWT_SECRET must be a real secret (hardening, 2026-11-30). Anyone who knows
// it can sign their own session. The .env.example placeholder is refused
// outright; a short one only warns, so an existing deploy can't be taken
// down by this check. Generate one with:
//   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
const JWT_PLACEHOLDER = 'your_jwt_secret_here';
if (process.env.JWT_SECRET === JWT_PLACEHOLDER) {
  console.error('JWT_SECRET is still the .env.example placeholder. Set a random secret. Refusing to start.');
  process.exit(1);
}
if (process.env.JWT_SECRET.length < 32) {
  console.error(
    `WARNING: JWT_SECRET is only ${process.env.JWT_SECRET.length} characters. ` +
      'Use at least 32 random characters (see config/env.js).'
  );
}

// Without PROXY_KEY the API can't tell visitors apart behind the site's
// proxy, so every visitor shares one sign-in and contact limit (src/proxy.ts).
if (process.env.NODE_ENV === 'production' && !process.env.PROXY_KEY) {
  console.error(
    'WARNING: PROXY_KEY is not set. Every visitor will share one rate limit. ' +
      'Set the same value on Render and Vercel.'
  );
}

const CLOUDINARY_KEYS = [
  'CLOUDINARY_CLOUD_NAME',
  'CLOUDINARY_API_KEY',
  'CLOUDINARY_API_SECRET',
];
const missingCloudinary = CLOUDINARY_KEYS.filter((key) => !process.env[key]);

if (missingCloudinary.length > 0) {
  console.warn(
    `Cloudinary is not configured (missing ${missingCloudinary.join(', ')}). ` +
      'Reads will work; photo upload and delete will fail.'
  );
}
