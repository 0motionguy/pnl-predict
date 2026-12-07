import "server-only";

import { db } from "@/lib/db";

/**
 * PREDICT'S DOOR TO THE APP'S REFERRAL CODES. A Predict link carries one of the app's referral codes (`ReferralCode`:
 * code -> its owner's wallet, a row that never changes). Predict binds a wallet to a code only through this check,
 * which mirrors the app's own referral binding:
 *
 *   unknown   the code resolves to nobody
 *   self      the code's owner is the trading wallet itself
 *   same_x    the owner and the trader are two wallets of one X account (store.ts `sameXAccount`), read here as any
 *             X identity the two wallets share
 *
 * Reads only. Predict never writes `ReferralBinding` or `ReferralCredit`: its test earnings stay in its own tables.
 */
export type ReferrerVerdict = { ok: true; referrerWallet: string } | { ok: false; reason: "unknown" | "self" | "same_x" };

export async function predictReferrerOf(code: string, wallet: string): Promise<ReferrerVerdict> {
  const owner = await db().referralCode.findFirst({ where: { code }, select: { wallet: true } });
  if (owner === null) return { ok: false, reason: "unknown" };
  if (owner.wallet === wallet) return { ok: false, reason: "self" };
  const identities = await db().xIdentityWallet.findMany({ where: { wallet: { in: [owner.wallet, wallet] } }, select: { wallet: true, xUserId: true } });
  const ownerX = new Set(identities.filter((row) => row.wallet === owner.wallet).map((row) => row.xUserId));
  if (identities.some((row) => row.wallet === wallet && ownerX.has(row.xUserId))) return { ok: false, reason: "same_x" };
  return { ok: true, referrerWallet: owner.wallet };
}
