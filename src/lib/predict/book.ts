import "server-only";

import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { PublicKey, type Connection, type TokenBalance, type VersionedTransactionResponse } from "@solana/web3.js";

import { db } from "@/lib/db";
import { log } from "@/lib/observability/log";
import { isSubjectKey } from "@/lib/predict/contract";

import { COLLATERAL } from "./engine";
import { splitFee } from "./fees";
import { predictReferrerOf } from "./port/referral";
import { withDevnet } from "./wall";

/**
 * BOOKING. A trade is booked once, from the FINALIZED transaction's own token
 * balances, never from what the ticket asked for or what the quote said:
 *
 *   buy    tokens out = the change in the wallet's account of the picked side; dollars in = the change in the
 *          wallet's test-dollar account; the fee receipt `c` = the change in the market creator's test-dollar
 *          account in that same transaction (the engine pays the creator's 1% there). `c` is split by fees.ts.
 *   sell   shares in = the fall in the wallet's account of the sold side; dollars out = the rise in the wallet's
 *          test-dollar account; `c` as for a buy (the creator's half of the engine's 2% off the curve's payout), split
 *          the same way. Stored as the wallet's change the way a buy counts it: shares in as NEGATIVE tokens out,
 *          dollars out as NEGATIVE dollars in (trade.ts positions read them so). Never binds a referral.
 *   claim  the dollars paid = the change in the wallet's test-dollar account. No fee, no accrual.
 *
 * EVIDENCE OR NOTHING (a creator "before" entry without its owner could turn a 0.02 fee into a booked 100.02, and an
 * answer with no balance arrays could book a trade with no evidence at all). Every amount is a
 * pair of entries for ONE account, matched by its position in the transaction and its mint, never summed by owner:
 *
 *   - the account is found by its address in the transaction's account list (its associated token account), or, when
 *     the answer carries no list, by owner and mint, which must point at exactly one position;
 *   - an account that must have existed before (the buyer's test dollars, the creator's fee account) needs both its
 *     "before" and "after" entries;
 *   - an account the transaction may have created (the picked side's account on a first buy, a claimer's test-dollar
 *     account) may lack a "before" entry only when the answer's lamport balances show it did not exist;
 *   - an entry whose mint is not the expected one, or anything missing, leaves the trade `landed`, to be read again.
 *
 * Once per trade: the move from `landed` to `booked` is a conditional update inside the same database transaction as
 * the accruals, and an accrual is unique per (trade, kind, beneficiary). A trade signed by the market's own authority
 * is never fee-bearing (its seed money moves through the same account).
 *
 * Referral: the sharer's code a wallet arrived with is bound at that wallet's FIRST booked buy (the signature proves
 * the wallet is held) and never rebound, and only when the code has a real owner who is not the trader
 * (port/referral.ts). Its accrual is booked to `ref:<code>` (a code's owner never changes). Nothing here writes the
 * app's referral ledger.
 */

interface AccountRule {
  owner: PublicKey;
  mint: PublicKey;
  /** True: the account must hold "before" and "after" entries. False: it may be new in this transaction. */
  existedBefore: boolean;
}

export interface Evidence {
  slot: number;
  blockTime: Date | null;
  failed: boolean;
  /** The account's change in base units, or null when the answer does not prove it. */
  change: (rule: AccountRule) => bigint | null;
}

const ataOf = (mint: PublicKey, owner: PublicKey): PublicKey => getAssociatedTokenAddressSync(mint, owner, true);
/** The creator's share of a buy is 1% of its dollars in (@pm-amm/sdk: SWAP_FEE_BPS 200, split 50/50 DAO and creator). */
const CREATOR_FEE_DIVISOR = 100n;

function accountKeysOf(response: VersionedTransactionResponse): PublicKey[] | null {
  try {
    const message = response.transaction?.message;
    if (message === undefined) return null;
    const keys = message.getAccountKeys({ accountKeysFromLookups: response.meta?.loadedAddresses ?? undefined });
    const out: PublicKey[] = [];
    for (let index = 0; index < keys.length; index += 1) {
      const key = keys.get(index);
      if (key === undefined) return null;
      out.push(key);
    }
    return out;
  } catch {
    return null;
  }
}

const amountOf = (entry: TokenBalance): bigint | null => {
  const text = entry.uiTokenAmount?.amount;
  return typeof text === "string" && /^[0-9]{1,30}$/.test(text) ? BigInt(text) : null;
};

/** The node's answer, as evidence. Pure, so every shape a node can send is pinned by a test. */
export function evidenceOf(response: VersionedTransactionResponse): Evidence {
  const meta = response.meta;
  const before = meta?.preTokenBalances;
  const after = meta?.postTokenBalances;
  const keys = accountKeysOf(response);
  const lamportsBefore = meta?.preBalances;

  const indexOf = (rule: AccountRule): number | null => {
    if (keys !== null) {
      const address = ataOf(rule.mint, rule.owner);
      const index = keys.findIndex((key) => key.equals(address));
      return index >= 0 ? index : null;
    }
    // No account list: owner and mint must point at exactly one position across both arrays.
    const positions = new Set(
      [...(before ?? []), ...(after ?? [])].filter((entry) => entry.owner === rule.owner.toBase58() && entry.mint === rule.mint.toBase58()).map((entry) => entry.accountIndex),
    );
    return positions.size === 1 ? [...positions][0]! : null;
  };

  return {
    slot: response.slot,
    blockTime: response.blockTime == null ? null : new Date(response.blockTime * 1000),
    failed: meta === null || meta === undefined || meta.err !== null,
    change: (rule) => {
      if (!Array.isArray(before) || !Array.isArray(after)) return null;
      const index = indexOf(rule);
      if (index === null) return null;
      const pre = before.filter((entry) => entry.accountIndex === index);
      const post = after.filter((entry) => entry.accountIndex === index);
      if (pre.length > 1 || post.length > 1) return null;
      const mint = rule.mint.toBase58();
      if (pre.some((entry) => entry.mint !== mint) || post.some((entry) => entry.mint !== mint)) return null;
      // An entry that names an owner must name this one (a missing owner is allowed: the position decides).
      const owner = rule.owner.toBase58();
      if ([...pre, ...post].some((entry) => entry.owner !== undefined && entry.owner !== owner)) return null;
      if (post.length === 0) return null; // every account booked here exists after the transaction
      const postAmount = amountOf(post[0]!);
      if (postAmount === null) return null;
      if (pre.length === 1) {
        const preAmount = amountOf(pre[0]!);
        return preAmount === null ? null : postAmount - preAmount;
      }
      // No "before" entry: proven new only by a zero lamport balance before the transaction.
      if (rule.existedBefore || !Array.isArray(lamportsBefore) || lamportsBefore[index] !== 0) return null;
      return postAmount;
    },
  };
}

export type BookAnswer = { state: "booked" | "landed" | "failed" | "pending" | "built"; kind: string } | null;

const held = (trade: { id: string; kind: string }, why: string): BookAnswer => {
  log("warn", "predict.book", { event: "book_held", trade: trade.id, why });
  return { state: "landed", kind: trade.kind };
};

/**
 * Book one landed trade. `landed` back means the finalized transaction does not prove it yet (ask again); anything
 * already past `landed` is answered as it stands.
 */
export async function bookLanded(signature: string): Promise<BookAnswer> {
  const trade = await db().predictTrade.findUnique({ where: { signature } });
  if (trade === null) return null;
  if (trade.state !== "landed") return { state: trade.state as "booked" | "failed" | "pending" | "built", kind: trade.kind };
  const market = await db().predictMarket.findUnique({ where: { id: trade.marketId }, select: { id: true, authority: true, yesMint: true, noMint: true, beneficiaries: true } });
  if (market === null || market.yesMint === null || market.noMint === null) return held(trade, "no_market");

  // A node that answers null may lag or keep no history: the next node is asked. So is one that answers the
  // transaction without its balances: that node cannot prove the trade, and the first node must not pin a trade held
  // for good. With none holding it, the trade stays landed for later.
  const read = await withDevnet("trade", async (connection: Connection) => {
    const found = await connection.getTransaction(signature, { commitment: "finalized", maxSupportedTransactionVersion: 0 });
    if (found === null) throw new Error("transaction not on this node");
    if (found.meta === null || !Array.isArray(found.meta.preTokenBalances) || !Array.isArray(found.meta.postTokenBalances)) throw new Error("transaction without its balances on this node");
    return found;
  });
  if (!read.ok) return { state: "landed", kind: trade.kind };
  const evidence = evidenceOf(read.value);
  // settlePending saw it finalized without an error; a node that disagrees is logged and the trade waits.
  if (evidence.failed) return held(trade, "status_disagrees");

  const wallet = new PublicKey(trade.wallet);
  const authority = new PublicKey(market.authority);
  const booked = { state: "booked", bookedAt: new Date(), slot: BigInt(evidence.slot), blockTime: evidence.blockTime };

  if (trade.kind === "claim") {
    const paid = evidence.change({ owner: wallet, mint: COLLATERAL, existedBefore: false });
    if (paid === null || paid < 0n) return held(trade, "claim_evidence_missing");
    const moved = await db().predictTrade.updateMany({ where: { id: trade.id, state: "landed" }, data: { ...booked, claimPaidMicro: paid } });
    return { state: moved.count === 1 ? "booked" : ((await stateOf(trade.id)) ?? "landed"), kind: trade.kind };
  }

  if (trade.kind !== "buy" && trade.kind !== "sell") return held(trade, "unknown_kind");
  const sideMint = new PublicKey(trade.side === "no" ? market.noMint : market.yesMint);
  // The creator's account is the authority's test-dollar account; a trade by the authority itself books no fee.
  const ownTrade = wallet.equals(authority);
  const receipt = ownTrade ? 0n : evidence.change({ owner: authority, mint: COLLATERAL, existedBefore: true });
  let columns: { tokensOutMicro: bigint; usdcInMicro: bigint };
  if (trade.kind === "sell") {
    // The sold side's account held the shares before; the test-dollar account may be new (the sale created it).
    const sharesChange = evidence.change({ owner: wallet, mint: sideMint, existedBefore: true });
    const dollarsOut = evidence.change({ owner: wallet, mint: COLLATERAL, existedBefore: false });
    if (sharesChange === null || dollarsOut === null || receipt === null) return held(trade, "sell_evidence_missing");
    const sharesIn = -sharesChange;
    // A share never pays more than one test dollar.
    if (receipt < 0n || sharesIn <= 0n || dollarsOut <= 0n || dollarsOut > sharesIn) return held(trade, "sell_evidence_impossible");
    // The creator's half of the 2% is 1% of what the curve paid out before the fee, at most dollars out × 100/98; more
    // (one unit of rounding allowed) is other money beside the sale, never booked as a fee.
    const curvePaid = dollarsOut + (dollarsOut + 48n) / 49n;
    if (!ownTrade && receipt > curvePaid / CREATOR_FEE_DIVISOR + 1n) return held(trade, "sell_fee_too_large");
    columns = { tokensOutMicro: -sharesIn, usdcInMicro: -dollarsOut };
  } else {
    const dollarsChange = evidence.change({ owner: wallet, mint: COLLATERAL, existedBefore: true });
    const tokensOut = evidence.change({ owner: wallet, mint: sideMint, existedBefore: false });
    if (dollarsChange === null || tokensOut === null || receipt === null) return held(trade, "buy_evidence_missing");
    const dollarsIn = -dollarsChange;
    if (receipt < 0n || tokensOut <= 0n || dollarsIn <= 0n || receipt > dollarsIn) return held(trade, "buy_evidence_impossible");
    // The creator's half of the engine's 2% (SWAP_FEE_BPS 200, half to the DAO) is 1% of the dollars in. More than that
    // (one unit of rounding allowed) means other money reached the creator account in the same transaction, a transfer
    // beside the buy: it is never booked as a fee.
    if (!ownTrade && receipt > dollarsIn / CREATOR_FEE_DIVISOR + 1n) return held(trade, "buy_fee_too_large");
    columns = { tokensOutMicro: tokensOut, usdcInMicro: dollarsIn };
  }
  const beneficiaries = Array.isArray(market.beneficiaries) ? market.beneficiaries.filter((key): key is string => typeof key === "string" && isSubjectKey(key)) : [];

  // The sharer's code, checked before anything is written: a real owner who is not this trader (port/referral.ts),
  // and only for the wallet's first booked buy. A sell never binds one.
  let bindCode: string | null = null;
  if (trade.kind === "buy" && trade.refCode !== null) {
    const bound = await db().predictReferral.findUnique({ where: { wallet: trade.wallet }, select: { code: true } });
    const earlier = bound === null ? await db().predictTrade.count({ where: { wallet: trade.wallet, kind: "buy", state: "booked", id: { not: trade.id } } }) : 1;
    if (bound === null && earlier === 0) {
      const verdict = await predictReferrerOf(trade.refCode, trade.wallet);
      if (verdict.ok) bindCode = trade.refCode;
      else log("info", "predict.book", { event: "referral_refused", trade: trade.id, reason: verdict.reason });
    }
  }

  const outcome = await db().$transaction(async (tx) => {
    const moved = await tx.predictTrade.updateMany({
      where: { id: trade.id, state: "landed" },
      data: { ...booked, ...columns, creatorReceiptMicro: receipt },
    });
    if (moved.count !== 1) return "already";
    if (bindCode !== null) await tx.predictReferral.createMany({ data: [{ wallet: trade.wallet, code: bindCode, tradeId: trade.id }], skipDuplicates: true });
    const binding = await tx.predictReferral.findUnique({ where: { wallet: trade.wallet }, select: { code: true } });
    if (receipt === 0n) return "booked";
    const split = splitFee(receipt, beneficiaries, binding !== null);
    const rows = [
      ...split.traders.map((part) => ({ kind: "trader", beneficiary: part.beneficiary, amountMicro: part.amount })),
      ...(binding !== null ? [{ kind: "referral", beneficiary: `ref:${binding.code}`, amountMicro: split.referral }] : []),
      { kind: "pnl", beneficiary: "pnl", amountMicro: split.pnl },
    ];
    await tx.predictAccrual.createMany({ data: rows.map((row) => ({ ...row, tradeId: trade.id, marketId: market.id })), skipDuplicates: true });
    return "booked";
  });
  if (outcome === "booked") log("info", "predict.book", { event: "trade_booked", trade: trade.id, receipt: receipt.toString() });
  return { state: outcome === "booked" ? "booked" : ((await stateOf(trade.id)) ?? "landed"), kind: trade.kind };
}

async function stateOf(id: string): Promise<"booked" | "landed" | "failed" | "pending" | "built" | null> {
  const row = await db().predictTrade.findUnique({ where: { id }, select: { state: true } });
  return (row?.state as "booked" | "landed" | "failed" | "pending" | "built" | undefined) ?? null;
}

/** The creator account the fee lands in, for the reconciler and the operator report. */
export const creatorAccountOf = (authority: PublicKey): PublicKey => ataOf(COLLATERAL, authority);
