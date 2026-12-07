/**
 * SHIM for the app's money words (the figure as every PNL board prints it). predict-format.ts takes `countedSigned` from
 * it; the four functions below are the app's, unchanged.
 */

/** `$7.3K`, `$2.5M`, `$412`. Null below half a dollar. */
export function money(v: number | null | undefined): string | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0.5) return null;
  return "$" + (v >= 1e6 ? (v / 1e6).toFixed(1) + "M" : v >= 1e3 ? (v / 1e3).toFixed(1) + "K" : v.toFixed(0));
}

/** A signed `money`, with `+` and a minus sign; null when there is no figure. */
export function signed(v: number | null | undefined): string | null {
  if (typeof v !== "number" || !Number.isFinite(v)) return null;
  const m = money(Math.abs(v));
  return m === null ? null : (v >= 0 ? "+" : "−") + m;
}

/** The one dollar zero a board prints: a figure that was counted and came to zero. */
const COUNTED_ZERO = "$0";

/** A real figure `signed` rounds away (under half a dollar either side of zero): a counted zero, neither gain nor loss. */
export function countedZero(v: number | null | undefined): boolean {
  return typeof v === "number" && Number.isFinite(v) && signed(v) === null;
}

/** A `signed` figure that was counted: a counted zero prints as the dollar zero, and only a figure nobody read is null. */
export function countedSigned(v: number | null | undefined): string | null {
  return countedZero(v) ? COUNTED_ZERO : signed(v);
}
