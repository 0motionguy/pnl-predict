import { timingSafeEqual } from "node:crypto";

/**
 * SHIM for the host app's constant-time compare the relay uses to check a build tag (relay.ts). Lengths first, because
 * `timingSafeEqual` throws on a length mismatch rather than returning false.
 */
export function macsEqual(expected: string, received: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(received, "utf8");
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}
