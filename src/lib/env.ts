/**
 * SHIM for the three readings of the host app's environment module the library makes. Predict's own variables live in
 * src/lib/predict/port/env.ts; these are the host's:
 *
 *   turnstileSecret()      Cloudflare Turnstile's secret for the human check before test funds are handed out
 *                          (fund.ts). Unset outside production: the check is skipped there; unset in production: refused.
 *   isProduction()         NODE_ENV is "production".
 *   sessionSecret()        the host app's session secret, when it has one, so the relay secret can never be the same
 *                          value (relay.ts). This repo has no app session, so it reads APP_SESSION_SECRET and is
 *                          normally unset.
 */
function optional(name: string): string | undefined {
  const value = process.env[name];
  return value && value.trim().length > 0 ? value.trim() : undefined;
}

export const env = {
  turnstileSecret: (): string | undefined => optional("TURNSTILE_SECRET_KEY"),
  isProduction: (): boolean => process.env.NODE_ENV === "production",
  sessionSecret: (): string | undefined => optional("APP_SESSION_SECRET"),
};
