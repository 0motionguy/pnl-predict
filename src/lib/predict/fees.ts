/**
 * PREDICT FEE BOOKING. Integer micro-units only.
 *
 * The visitor pays the engine's 2% once, on the dollar leg. Half goes to the engine's DAO. The other half, `c`,
 * lands in the market creator's account: that receipt, read from the finalized transaction, is the only input
 * here. Inside `c`:
 *
 *   trader pool  = floor(c / 2), split equally across the market's frozen beneficiaries (floor each);
 *   PNL gross    = c - trader pool;
 *   referral     = floor(PNL gross x 40%) when the wallet has a referrer, else 0 (40% of PNL's 0.50%; the app's
 *                  general referral share is a different category and is not touched);
 *   PNL keeps    = c - everything paid to traders - referral (it takes the rounding dust).
 *
 * Example: 1,000 test dollars in gives 10 protocol, 2.5 + 2.5 traders, 2 referrer, 3 PNL.
 * The parts always add up to `c`, never more. Winners are paid from the market's collateral, never from this.
 */

export const PREDICT_REFERRAL_PERCENT = 40n;

export interface FeeSplit {
  /** The creator account's receipt for this trade, micro-units. */
  receipt: bigint;
  /** One entry per beneficiary, in the market's frozen order. */
  traders: { beneficiary: string; amount: bigint }[];
  referral: bigint;
  pnl: bigint;
}

export function splitFee(receipt: bigint, beneficiaries: readonly string[], hasReferrer: boolean): FeeSplit {
  if (receipt < 0n) throw new RangeError("a fee receipt is never negative");
  if (new Set(beneficiaries).size !== beneficiaries.length) throw new RangeError("a beneficiary is listed twice");
  const pool = beneficiaries.length === 0 ? 0n : receipt / 2n;
  const each = beneficiaries.length === 0 ? 0n : pool / BigInt(beneficiaries.length);
  const traders = beneficiaries.map((beneficiary) => ({ beneficiary, amount: each }));
  const paidToTraders = each * BigInt(beneficiaries.length);
  const pnlGross = receipt - pool;
  const referral = hasReferrer ? (pnlGross * PREDICT_REFERRAL_PERCENT) / 100n : 0n;
  const pnl = receipt - paidToTraders - referral;
  return { receipt, traders, referral, pnl };
}
