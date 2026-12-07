import "server-only";

import { PublicKey, type ConfirmedSignatureInfo, type Connection, type VersionedTransactionResponse } from "@solana/web3.js";
import bs58 from "bs58";

import { db } from "@/lib/db";
import { describeFailure } from "@/lib/errors";
import { log } from "@/lib/observability/log";
import { PREDICT_PROGRAM_ID, type PredictSide } from "@/lib/predict/contract";

import { isClaimData, SWAP_DISCRIMINATOR, swapOf } from "./engine";
import { messageHashOf } from "./relay";
import { withDevnet } from "./wall";

/**
 * DISCOVERY: a wallet can broadcast a trade itself, and anyone can trade a PNL market
 * straight through the engine. Their fees still land in PNL's creator account, so the traders' half of them is owed
 * too. The worker walks each listed market's finalized signatures, oldest first from where it last stopped, and books
 * what PNL's routes never saw:
 *
 *   - a signature PNL already holds (its routes stored it before sending) is passed over; one PNL holds as `failed`
 *     while the chain finalized it without an error goes back to `landed` (the finalized read decides) and is logged
 *   - a transaction whose message PNL built (the ticket's `built` row, same message hash) gets its signature and moves
 *     to `landed`: it keeps its referral code and wallet kind
 *   - any other transaction with exactly ONE engine buy (USDC to YES or NO), sell (YES or NO to USDC) or claim on this
 *     market, by a wallet that is not the market's authority (its seed moves through the same instructions), becomes a
 *     `landed` trade with `walletKind` "direct" and `source` "sweep"
 *   - the sweep (worker.ts) then books it from its own finalized balances, exactly like a routed trade (book.ts)
 *   - switches between sides, more than one engine trade, or an engine call on ANOTHER market in the same transaction
 *     are never booked (booking proves one trade on one market per signature): each is kept as an `unbooked` row with
 *     its signature and logged as an error, so the creator fee it carried is never lost from view
 *   - a buy found here gets no claim or sell paid for by PNL, and a trade found here fills none of PNL's send rations
 *     (trade.ts, rations.ts)
 *
 * Bounded like every pass of the tick: two markets a tick, the one swept longest ago first, and only markets that
 * closed less than two days ago or still have a backlog to read; at most ten transactions read a tick; the cursor
 * moves only past signatures fully looked at, so a node that lags only delays. More than 3,000 new signatures: the
 * pass remembers how far down it listed (`sweptBefore`) and the next ones list on to the cursor, then read upward.
 */

const MAX_MARKETS = 2;
const MAX_READS = 10;
const PAGE = 1_000;
const MAX_PAGES = 3;
const LISTED = ["open", "closed", "observing", "awaiting_verification", "resolved", "void"];
/** How long after its close a market stays in the rotation (a finalized buy shows on the market a little after it). */
const SWEEP_AFTER_CLOSE_MS = 2 * 24 * 3_600_000;
const PROGRAM = PREDICT_PROGRAM_ID;

export type EngineAct =
  /** A buy: `amountIn` test dollars for at least `minOut` shares. A sell: `amountIn` shares for at least `minOut` dollars. */
  | { kind: "buy" | "sell"; side: PredictSide; wallet: string; amountIn: bigint; minOut: bigint }
  | { kind: "claim"; wallet: string }
  /** `feeBearing`: a swap PNL cannot book (a switch of sides, an unreadable one) still paid PNL's creator fee. */
  | { kind: "other"; what: string; wallet: string | null; feeBearing: boolean };

const startsWith = (data: Uint8Array, prefix: Buffer): boolean => data.length >= prefix.length && prefix.equals(Buffer.from(data.subarray(0, prefix.length)));

/** What one engine instruction did, from its data (engine.ts reads the IDL's discriminators and directions). */
function actOf(data: Uint8Array, accounts: string[]): EngineAct {
  const wallet = accounts[0] ?? null;
  if (startsWith(data, SWAP_DISCRIMINATOR)) {
    const swap = swapOf(data);
    if (swap === null || wallet === null) return { kind: "other", what: "swap_unreadable", wallet, feeBearing: true };
    const { direction, amountIn, minOut } = swap;
    if (direction === "usdc_to_yes" || direction === "usdc_to_no") return { kind: "buy", side: direction === "usdc_to_yes" ? "yes" : "no", wallet, amountIn, minOut };
    if (direction === "yes_to_usdc" || direction === "no_to_usdc") return { kind: "sell", side: direction === "yes_to_usdc" ? "yes" : "no", wallet, amountIn, minOut };
    return { kind: "other", what: direction, wallet, feeBearing: true };
  }
  if (isClaimData(data)) return wallet === null ? { kind: "other", what: "claim_unreadable", wallet, feeBearing: false } : { kind: "claim", wallet };
  // Liquidity in or out, a pair redeemed, residuals: no fee and nothing a position counts.
  return { kind: "other", what: "engine_instruction", wallet, feeBearing: false };
}

/**
 * Every engine instruction in one finalized transaction that names `market` as its market account (the second account
 * of a swap and a claim), top level and called from another program alike; `elsewhere` counts the engine instructions
 * on any OTHER market in the same transaction (its fee lands in the same creator account, so booking one market's
 * trade from it would count the other's money too). Pure: what the transaction says.
 */
export function engineActsOn(response: VersionedTransactionResponse, market: string): { acts: EngineAct[]; elsewhere: number; messageHash: string } {
  const message = response.transaction.message;
  const keys = message.getAccountKeys({ accountKeysFromLookups: response.meta?.loadedAddresses ?? undefined });
  const keyAt = (index: number): string | null => keys.get(index)?.toBase58() ?? null;
  const acts: EngineAct[] = [];
  let elsewhere = 0;
  const consider = (programIndex: number, accountIndexes: readonly number[], data: Uint8Array) => {
    if (keyAt(programIndex) !== PROGRAM) return;
    const accounts = accountIndexes.map((index) => keyAt(index) ?? "");
    if (accounts[1] !== market) {
      elsewhere += 1;
      return;
    }
    acts.push(actOf(data, accounts));
  };
  for (const ix of message.compiledInstructions) consider(ix.programIdIndex, ix.accountKeyIndexes, ix.data);
  for (const group of response.meta?.innerInstructions ?? []) for (const ix of group.instructions) consider(ix.programIdIndex, ix.accounts, bs58.decode(ix.data));
  return { acts, elsewhere, messageHash: messageHashOf(message.serialize()) };
}

type Swept = { id: string; marketAddress: string; authority: string; sweptSignature: string | null; sweptBefore: string | null };
type Outcome = "found" | "matched" | "known" | "unbooked" | "none";

/**
 * Signatures on the market's account newer than its cursor and older than `from` (the oldest one an earlier pass
 * listed, or the top), at most three pages. `done` with them oldest first once the cursor is reached; else `deeper`
 * with the oldest one listed, where the next pass goes on (a backlog is walked down over passes, never jumped).
 */
async function newSignatures(connection: Connection, address: PublicKey, until: string | null, from: string | null): Promise<{ done: true; list: ConfirmedSignatureInfo[] } | { done: false; oldest: string }> {
  const newestFirst: ConfirmedSignatureInfo[] = [];
  let before: string | undefined = from ?? undefined;
  let lastAsked: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    lastAsked = before;
    const batch = await connection.getSignaturesForAddress(address, { until: until ?? undefined, before, limit: PAGE }, "finalized");
    newestFirst.push(...batch);
    if (batch.length < PAGE) return { done: true, list: newestFirst.reverse() };
    before = batch.at(-1)!.signature;
  }
  // The anchor is where the LAST page began, not its end: the next pass lists that whole page again and anything below
  // it, so the stretch it reads is never empty and every round of a backlog moves the cursor (the anchor itself stays
  // above the stretch and is read once the walk comes back from the top).
  return { done: false, oldest: lastAsked! };
}

/**
 * A transaction PNL cannot book as one trade still paid PNL's creator fee, or may have: it is kept as an `unbooked` row
 * with its signature (never swept, never a position, never an accrual) so the fee it carried can be accounted for by
 * hand, and logged as an error.
 */
async function keepUnbooked(market: Swept, signature: string, wallet: string | null, what: string[], at: Date): Promise<Outcome> {
  log("error", "predict.discover", { event: "trade_not_booked", market: market.id, signature, acts: what });
  await db().predictTrade.createMany({
    data: [{ marketId: market.id, kind: "unbooked", wallet: wallet ?? "unknown", walletKind: "direct", signature, state: "unbooked", source: "sweep", sentAt: at, errorDetail: what.join(",").slice(0, 300) }],
    skipDuplicates: true,
  });
  return "unbooked";
}

/** One finalized transaction on a market's account, recorded as a trade when it is one PNL has not seen. */
async function recordTransaction(market: Swept, signature: string, response: VersionedTransactionResponse, now: Date): Promise<Outcome> {
  const { acts, elsewhere, messageHash } = engineActsOn(response, market.marketAddress);
  const theirs = acts.filter((act) => act.wallet !== market.authority && (act.kind !== "other" || act.feeBearing));
  if (theirs.length === 0) return "none";
  const at = response.blockTime === null || response.blockTime === undefined ? now : new Date(response.blockTime * 1000);
  const [act] = theirs;
  if (theirs.length > 1 || act!.kind === "other" || elsewhere > 0) {
    const what = [...theirs.map((one) => (one.kind === "other" ? one.what : one.kind)), ...(elsewhere > 0 ? [`other_market_x${elsewhere}`] : [])];
    return keepUnbooked(market, signature, act!.wallet, what, at);
  }
  // The ticket built this exact message: its own row takes the signature (and keeps its referral code).
  const built = await db().predictTrade.updateMany({ where: { messageHash, signature: null, state: "built" }, data: { signature, state: "landed", sentAt: at } });
  if (built.count === 1) return "matched";
  const trade = act as Extract<EngineAct, { kind: "buy" | "sell" | "claim" }>;
  const swap = trade.kind === "claim" ? null : trade;
  const created = await db().predictTrade.createMany({
    data: [
      {
        marketId: market.id,
        kind: trade.kind,
        wallet: trade.wallet,
        walletKind: "direct",
        side: swap?.side ?? null,
        amountInMicro: swap?.amountIn ?? null,
        minOutMicro: swap?.minOut ?? null,
        signature,
        state: "landed",
        source: "sweep",
        sentAt: at,
      },
    ],
    skipDuplicates: true,
  });
  if (created.count === 1) log("info", "predict.discover", { event: "trade_found", market: market.id, kind: trade.kind });
  return created.count === 1 ? "found" : "known";
}

async function discoverMarket(market: Swept, now: Date, budget: number, deadline: number): Promise<{ reads: number; found: number; matched: number }> {
  const tally = { reads: 0, found: 0, matched: 0 };
  const listed = await withDevnet("trade", (connection) => newSignatures(connection, new PublicKey(market.marketAddress), market.sweptSignature, market.sweptBefore));
  if (!listed.ok) return tally;
  // Only this process (the lease's leader) moves a cursor, and only forward from the one it read.
  const unchanged = { id: market.id, sweptSignature: market.sweptSignature, sweptBefore: market.sweptBefore };
  if (!listed.value.done) {
    // A backlog deeper than one pass lists: remember how far down this pass listed; the next one lists on from there
    // until it reaches the cursor, then reads that oldest stretch first (a backlog must never stop a market's discovery
    // for good).
    log("warn", "predict.discover", { event: "backlog", market: market.id, pages: MAX_PAGES });
    await db().predictMarket.updateMany({ where: unchanged, data: { sweptBefore: listed.value.oldest, sweptAt: now } });
    return tally;
  }
  const list = listed.value.list;
  let cursor = market.sweptSignature;
  let looked = 0;
  for (const info of list) {
    if (tally.reads >= budget || Date.now() > deadline) break;
    if (info.err === null) {
      const known = await db().predictTrade.findUnique({ where: { signature: info.signature }, select: { id: true, state: true } });
      if (known !== null) {
        if (known.state === "failed") {
          // PNL wrote it off while the chain finalized it without an error: the finalized read is the authority, so
          // the trade goes back to `landed` and the sweep books it from its own balances.
          const back = await db().predictTrade.updateMany({ where: { id: known.id, state: "failed" }, data: { state: "landed", errorDetail: null } });
          log("error", "predict.discover", { event: "failed_but_finalized", trade: known.id, signature: info.signature, relanded: back.count === 1 });
        }
      } else {
        tally.reads += 1;
        const read = await withDevnet("trade", async (connection) => {
          const found = await connection.getTransaction(info.signature, { commitment: "finalized", maxSupportedTransactionVersion: 0 });
          if (found === null || found.meta === null) throw new Error("transaction not on this node");
          // A node that keeps no inner instructions cannot show an engine call made from another program: it proves
          // nothing, and the next node is asked (as book.ts asks for balances).
          if (!Array.isArray(found.meta.innerInstructions)) throw new Error("transaction without its inner instructions on this node");
          return found;
        });
        // No node holds it yet: stop here and resume from this signature next time.
        if (!read.ok) break;
        const outcome = await recordTransaction(market, info.signature, read.value, now);
        if (outcome === "found") tally.found += 1;
        if (outcome === "matched") tally.matched += 1;
      }
    }
    cursor = info.signature;
    looked += 1;
  }
  // The stretch from the backlog's anchor down to the cursor is read: the next pass lists from the top again.
  const sweptBefore = looked === list.length ? null : market.sweptBefore;
  await db().predictMarket.updateMany({ where: unchanged, data: { sweptSignature: cursor, sweptBefore, sweptAt: now } });
  return tally;
}

/** One pass of discovery: the markets swept longest ago, within the tick's budget. */
export async function discoverTrades(now: Date, deadline = Number.POSITIVE_INFINITY): Promise<{ markets: number; found: number; matched: number }> {
  // Buys end at the close, so a market long past it holds no fee left to find: it leaves the rotation once its backlog
  // is read, and the open ones never wait behind every market ever listed.
  const markets = await db().predictMarket.findMany({
    where: { status: { in: LISTED }, yesMint: { not: null }, OR: [{ closesAt: { gt: new Date(now.getTime() - SWEEP_AFTER_CLOSE_MS) } }, { sweptBefore: { not: null } }] },
    orderBy: [{ sweptAt: { sort: "asc", nulls: "first" } }, { closesAt: "asc" }],
    take: MAX_MARKETS,
    select: { id: true, marketAddress: true, authority: true, sweptSignature: true, sweptBefore: true },
  });
  const total = { markets: 0, found: 0, matched: 0 };
  let reads = 0;
  for (const market of markets) {
    if (Date.now() > deadline || reads >= MAX_READS) break;
    try {
      const done = await discoverMarket(market, now, MAX_READS - reads, deadline);
      reads += done.reads;
      total.markets += 1;
      total.found += done.found;
      total.matched += done.matched;
    } catch (error) {
      log("error", "predict.discover", { event: "market_failed", market: market.id, detail: describeFailure(error) });
    }
  }
  return total;
}
