/**
 * SHIM for the host app's site origin. fund.ts compares the hostname Cloudflare Turnstile reports for a solved check
 * with this site's, in production. Set NEXT_PUBLIC_SITE_ORIGIN to the site that serves the ticket; the default is PNL's.
 */
const origin = (value: string | undefined, fallback: string): string => {
  const trimmed = value?.trim();
  return (trimmed ? trimmed : fallback).replace(/\/+$/, "");
};

export const SITE_ORIGIN = origin(process.env.NEXT_PUBLIC_SITE_ORIGIN, "https://pnl.meme");
