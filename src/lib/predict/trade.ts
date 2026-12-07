import "server-only";

import { getAssociatedTokenAddressSync, unpackAccount } from "@solana/spl-token";
import { PublicKey, type Connection, type TransactionInstruction } from "@solana/web3.js";

import { db } from "@/lib/db";
import { log } from "@/lib/observability/log";
import { isUniqueViolation } from "@/lib/prisma-errors";
import type {
  BuildAnswer, BuildRequest, PositionsAnswer, PositionsRequest, PredictErrorCode, PredictPosition, PredictQuote, PredictSellQuote, PredictSide, QuoteAnswer, QuoteRequest, StatusAnswer,
  StatusRequest,
} from "@/lib/predict/contract";
import { MIN_SELL_SHARES_MICRO, PREDICT_NETWORK } from "@/lib/predict/contract";

import { bookLanded } from "./book";
import { buyInstructions, claimInstructions, COLLATERAL, compile, quoteBuy, quoteSell, readMarket, sellInstructions, type EngineMarket } from "./engine";
import { marketRowOf, picksOpen, type MarketRow } from "./markets";
import { predictKey } from "./port/keys";
import { readPredictSwitch } from "./port/switches";
import { RENT_RATIONS, rentSentCounts } from "./rations";
import { messageHashOf, predictRelayConfigured, predictTag, walletKey } from "./relay";
import { settlePending } from "./send";
import { walledGenesis, withDevnet, type WallRefusal } from "./wall";

export { RENT_RATIONS, SEND_RATIONS } from "./rations";

/**
 * THE TRADE CALLS: quote, build, status and positions behind `POST /api/v2/predict/*`. No
 * sign-in: any wallet, demo or own. The server builds, the visitor's wallet signs, send.ts sends only bytes this
 * server built and tagged, and nothing here ever signs. Every chain read goes through the Devnet wall.
 *
 *   quote      the engine's price NOW for a pick (stored reserves rescaled to today's liquidity, fee-aware), from a
 *              market read cached a few seconds so a ticket's presses never become one node read each
 *   build      ONE unsigned v0 transaction, fee payer = PNL's fund wallet (stage 0: nobody can get Devnet SOL), and
 *              its tag; the row is recorded as `built`, keyed by the message's sha256, before the bytes leave. A buy
 *              is refused after the close, above a quarter of the seed, when the price moved below the visitor's
 *              minimum, and when the wallet does not hold the dollars; a sell the same way after the close and below
 *              the minimum, and when the wallet holds fewer shares than it sells (read on chain); a claim only after
 *              the chain holds the result and the wallet holds winning tokens
 *   status     settles a pending trade from a finalized read (send.ts), then books a landed one once from the
 *              finalized transaction's own balances (book.ts). `landed` is answered as `pending`: not booked yet
 *   positions  booked trades, reconciled with the wallet's token balances on chain (one read for all of them)
 *
 * THE FUND WALLET'S SOL: it pays every fee and, the first time a wallet
 * picks in a market, the rent of its two outcome accounts (about 0.004 SOL), and nobody can get Devnet SOL. So:
 *   - PNL pays a pick's fee only for a wallet that passed the fund call's human check in the last week
 *     (`check_needed`), and a claim's only for a wallet that picked in that market through PNL;
 *   - a wallet that holds the rent in SOL pays it itself (an own wallet); PNL pays only for one that does not;
 *   - the picks PNL pays rent for are rationed, counted from the trade rows themselves (lasting, race-safe: a build
 *     records its row FIRST and counts after): per caller and per network a day here; over everybody an hour and a
 *     day, and every pick's fee, at send time from picks sent (send.ts, rations.ts);
 *   - below a floor of fund SOL every pick pauses (`picks_paused`) and claims keep the rest;
 *   - picks pause too while the switch has `trade` without `worker` (claims only: nothing would book a lost pick).
 */

export type TradeAnswer<T> = { ok: true; value: T } | { ok: false; code: PredictErrorCode };
/**
 * Who asks, hashed: the caller (an IPv6 /64 or one IPv4 address) and its network (/48 or /24). `sessionWallet`: the
 * wallet of the PNL session the request carried, if any. Never required and never a gate: it only marks the build
 * `signedIn` when it is the wallet the build is for, which is what makes that wallet an account in the report.
 */
export type TradeCaller = { caller: string; network: string; sessionWallet?: string | null };

/** The smallest pick: one test dollar. */
export const MIN_PICK_MICRO = 1_000_000n;
/** The largest pick is a quarter of the market's seed. */
export const MAX_PICK_SEED_SHARE = 4n;
/** The minimum out a quote proposes: 1% below its estimate (the engine refuses the swap below it). */
export const SLIPPAGE_BPS = 100;
/** The lowest minimum the server accepts: 5% below today's estimate (the Player Pass's ceiling). A ticket that sends
 *  less would leave the price guard to the client alone. */
export const MAX_SLIPPAGE_BPS = 500;
/** How long a quote holds on the ticket. The transaction's own life is its blockhash (about a minute). */
const QUOTE_LIFE_MS = 15_000;
/** A market read is shared for this long: never one node read per press. */
const MARKET_CACHE_MS = 3_000;
/** The network fee of one Predict transaction: two signatures (the fund wallet's and the visitor's). */
const NETWORK_FEE_LAMPORTS = 10_000;
/** Rent of one token account (165 bytes), fixed by the network's rent rules (stage 0: 2,039,280 lamports). */
export const TOKEN_ACCOUNT_RENT_LAMPORTS = 2_039_280n;
/** A wallet pays its own rent only when it keeps this much SOL besides. */
const VISITOR_SOL_CUSHION = 1_000_000n;
/** Below this much SOL in the fund wallet, picks pause; claims keep what is left. */
export const FUND_PICK_FLOOR_LAMPORTS = 500_000_000n;
const FUND_BALANCE_CACHE_MS = 30_000;
/** PNL pays a pick's network fee only for a wallet that passed the fund call's human check this recently. */
export const CHECK_LIFE_MS = 7 * 24 * 60 * 60_000;
/** A built pick holds its place in the ration while its blockhash can still land (about a minute, with margin). */
const BUILT_LIFE_MS = 2 * 60_000;
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

const fail = (code: PredictErrorCode): { ok: false; code: PredictErrorCode } => ({ ok: false, code });

export function wallCode(reason: WallRefusal): PredictErrorCode {
  if (reason === "process_off") return "switched_off";
  if (reason === "not_devnet" || reason === "wrong_genesis") return "not_devnet";
  return "refused_by_network";
}

const ata = (mint: PublicKey, owner: PublicKey): PublicKey => getAssociatedTokenAddressSync(mint, owner, true);

// ---------------------------------------------------------------------------------------------------------------
// The market, from the database and the chain, agreeing
// ---------------------------------------------------------------------------------------------------------------

type ChainRead = { ok: true; market: EngineMarket | null } | { ok: false; code: PredictErrorCode };
const reads = new Map<string, { at: number; read: Promise<ChainRead> }>();

function chainMarket(address: string): Promise<ChainRead> {
  const now = Date.now();
  const hit = reads.get(address);
  if (hit !== undefined && now - hit.at < MARKET_CACHE_MS) return hit.read;
  const read = withDevnet("trade", (connection) => readMarket(connection, new PublicKey(address))).then(
    (answer): ChainRead => (answer.ok ? { ok: true, market: answer.value } : { ok: false, code: wallCode(answer.reason) }),
  );
  if (reads.size >= 128) reads.clear();
  reads.set(address, { at: now, read });
  void read.then((answer) => {
    if (!answer.ok) reads.delete(address); // a failed read is never shared
  });
  return read;
}

/** Tests only. */
export function forgetMarketReads(): void {
  reads.clear();
  balanceReads.clear();
  fundBalance = null;
}

let fundBalance: { at: number; read: Promise<bigint | null> } | null = null;

/** The fund wallet's SOL, shared for 30 seconds; null when no node answers (never cached). */
export function fundLamports(): Promise<bigint | null> {
  const now = Date.now();
  if (fundBalance !== null && now - fundBalance.at < FUND_BALANCE_CACHE_MS) return fundBalance.read;
  const fund = predictKey("fund");
  if (fund === null) return Promise.resolve(null);
  const read = withDevnet("trade", (connection) => connection.getBalance(fund.publicKey, "confirmed")).then((answer) => (answer.ok ? BigInt(answer.value) : null));
  const entry = { at: now, read };
  fundBalance = entry;
  void read.then((value) => {
    if (value === null && fundBalance === entry) fundBalance = null;
  });
  return read;
}

/** Why picks cannot open right now, or null: claims only, or the fund wallet's SOL at its floor. */
async function picksPaused(): Promise<PredictErrorCode | null> {
  if ((await readPredictSwitch()).claimsOnly) return "picks_paused";
  const lamports = await fundLamports();
  if (lamports === null) return "refused_by_network";
  if (lamports < FUND_PICK_FLOOR_LAMPORTS) {
    log("warn", "predict.trade", { event: "fund_floor", lamports: lamports.toString() });
    return "picks_paused";
  }
  return null;
}

/** The stored market and the engine's account must describe the same market; anything else is never traded. */
function agrees(row: MarketRow, market: EngineMarket): boolean {
  return market.authority.toBase58() === row.authority && market.yesMint.toBase58() === row.yesMint && market.noMint.toBase58() === row.noMint;
}

async function marketOf(id: string): Promise<{ ok: true; row: MarketRow; market: EngineMarket } | { ok: false; code: PredictErrorCode }> {
  const row = await marketRowOf(id);
  if (row === null || row.yesMint === null || row.noMint === null) return fail("market_not_found");
  const read = await chainMarket(row.marketAddress);
  if (!read.ok) return read;
  if (read.market === null) return fail("market_not_found");
  if (!agrees(row, read.market)) {
    log("error", "predict.trade", { event: "market_disagrees", market: row.id });
    return fail("market_not_found");
  }
  return { ok: true, row, market: read.market };
}

async function openMarketOf(id: string, now: Date): Promise<{ ok: true; row: MarketRow; market: EngineMarket } | { ok: false; code: PredictErrorCode }> {
  const found = await marketOf(id);
  if (!found.ok) return found;
  if (!picksOpen(found.row, now) || found.market.resolved || Math.floor(now.getTime() / 1000) >= found.market.endTs) return fail("market_not_open");
  return found;
}

function amountCode(amount: bigint, row: MarketRow): PredictErrorCode | null {
  if (amount < MIN_PICK_MICRO) return "amount_too_small";
  if (amount > row.seedMicro / MAX_PICK_SEED_SHARE) return "amount_too_large";
  return null;
}

/**
 * A trade lands after it was quoted (a person signs, the chain confirms), and the engine's prices drift as its liquidity
 * runs down toward the close: on Devnet, a sale quoted within about two minutes of the
 * close and signed in 20 s missed a minimum set at the quote's own second. So a quote's minimum is the lower of now's
 * and SIGN_ALLOWANCE_S later's (never past the engine's last second); the figures it shows are now's.
 */
const SIGN_ALLOWANCE_S = 30;
const quoteSeconds = (market: EngineMarket, now: Date): [number, number] => {
  const at = Math.floor(now.getTime() / 1000);
  return [at, Math.max(at, Math.min(at + SIGN_ALLOWANCE_S, market.endTs - 1))];
};
/** The lower minimum, unless the later one pays nothing (the engine's last seconds): then now's stands. */
const lower = (now: bigint, later: bigint): bigint => (later > 0n && later < now ? later : now);

function quoteView(row: MarketRow, side: PredictSide, amount: bigint, market: EngineMarket, now: Date): PredictQuote | null {
  const [at, later] = quoteSeconds(market, now);
  const quote = quoteBuy(market, side, amount, at, SLIPPAGE_BPS);
  const minOut = lower(quote.minOut, quoteBuy(market, side, amount, later, SLIPPAGE_BPS).minOut);
  if (quote.tokensOut <= 0n || minOut <= 0n) return null;
  return {
    action: "buy",
    market: row.id,
    side,
    amountIn: amount.toString(),
    tokensOut: quote.tokensOut.toString(),
    fee: quote.fee.toString(),
    priceBefore: quote.priceBefore,
    priceAfter: quote.priceAfter,
    impactBps: quote.impactBps,
    minOut: minOut.toString(),
    maxLoss: amount.toString(),
    networkCost: { lamports: NETWORK_FEE_LAMPORTS, paidBy: "pnl" },
    expiresAt: new Date(now.getTime() + QUOTE_LIFE_MS).toISOString(),
  };
}

/** A sell of `shares` shares of `side` now; null when it would pay nothing (dust). */
function sellQuoteView(row: MarketRow, side: PredictSide, shares: bigint, market: EngineMarket, now: Date): PredictSellQuote | null {
  const [at, later] = quoteSeconds(market, now);
  const quote = quoteSell(market, side, shares, at, SLIPPAGE_BPS);
  const minOut = lower(quote.minOut, quoteSell(market, side, shares, later, SLIPPAGE_BPS).minOut);
  if (quote.dollarsOut <= 0n || minOut <= 0n) return null;
  return {
    action: "sell",
    market: row.id,
    side,
    sharesIn: shares.toString(),
    dollarsOut: quote.dollarsOut.toString(),
    fee: quote.fee.toString(),
    priceBefore: quote.priceBefore,
    priceAfter: quote.priceAfter,
    impactBps: quote.impactBps,
    minOut: minOut.toString(),
    networkCost: { lamports: NETWORK_FEE_LAMPORTS, paidBy: "pnl" },
    expiresAt: new Date(now.getTime() + QUOTE_LIFE_MS).toISOString(),
  };
}

// ---------------------------------------------------------------------------------------------------------------
// quote
// ---------------------------------------------------------------------------------------------------------------

/**
 * A buy (the default) prices test dollars in; a sell prices shares of `side` back to the market. A sell pauses with
 * picks (PNL's fund wallet pays its network fee too) and closes with them; it has no seed ceiling (the build refuses
 * more shares than the wallet holds), and the build refuses less than one share unless it is all the wallet holds
 * (`MIN_SELL_SHARES_MICRO`). The quote reads no wallet: it refuses only a sale that pays nothing.
 */
export async function quoteTrade(input: QuoteRequest & { action?: "buy" }, now?: Date): Promise<TradeAnswer<PredictQuote>>;
export async function quoteTrade(input: QuoteRequest & { action: "sell" }, now?: Date): Promise<TradeAnswer<PredictSellQuote>>;
export async function quoteTrade(input: QuoteRequest, now?: Date): Promise<TradeAnswer<QuoteAnswer>>;
export async function quoteTrade(input: QuoteRequest, now: Date = new Date()): Promise<TradeAnswer<QuoteAnswer>> {
  const amount = BigInt(input.amount);
  const paused = await picksPaused();
  if (paused !== null) return fail(paused);
  const found = await openMarketOf(input.market, now);
  if (!found.ok) return found;
  if (input.action === "sell") {
    const sell = sellQuoteView(found.row, input.side, amount, found.market, now);
    return sell === null ? fail("amount_too_small") : { ok: true, value: sell };
  }
  const tooMuch = amountCode(amount, found.row);
  if (tooMuch !== null) return fail(tooMuch);
  const quote = quoteView(found.row, input.side, amount, found.market, now);
  return quote === null ? fail("amount_too_small") : { ok: true, value: quote };
}

// ---------------------------------------------------------------------------------------------------------------
// build
// ---------------------------------------------------------------------------------------------------------------

/**
 * The picks PNL paid rent for, counted with this request's own row already in (it was recorded first): over any
 * ration means refused. Rows that can still land or did land count; a built one only while its blockhash lives; a
 * failed one never (a failed transaction creates no account). Here the caller's and the network's own counts, and,
 * as an early answer only, everybody's from picks already sent; send.ts holds everybody's count bindingly.
 */
async function rentRationCode(who: TradeCaller, now: Date): Promise<PredictErrorCode | null> {
  const live = {
    kind: "buy",
    rentLamports: { gt: 0n },
    OR: [{ state: { in: ["pending", "landed", "booked"] } }, { state: "built", createdAt: { gt: new Date(now.getTime() - BUILT_LIFE_MS) } }],
  };
  const day = new Date(now.getTime() - DAY_MS);
  const [caller, network, everybody] = await Promise.all([
    db().predictTrade.count({ where: { ...live, callerHash: who.caller, createdAt: { gt: day } } }),
    db().predictTrade.count({ where: { ...live, networkHash: who.network, createdAt: { gt: day } } }),
    rentSentCounts(db(), now),
  ]);
  if (caller > RENT_RATIONS.perCallerDay || network > RENT_RATIONS.perNetworkDay || everybody.lastHour >= RENT_RATIONS.perHour || everybody.lastDay >= RENT_RATIONS.perDay) {
    log("warn", "predict.trade", { event: "rent_ration", caller, network, ...everybody });
    return "pick_limit";
  }
  return null;
}

/** Whether the wallet passed the fund call's human check within CHECK_LIFE_MS (every funding row follows one). */
async function walletChecked(wallet: string, now: Date): Promise<boolean> {
  const row = await db().predictFunding.findFirst({ where: { wallet, createdAt: { gt: new Date(now.getTime() - CHECK_LIFE_MS) } }, select: { id: true } });
  return row !== null;
}


type Built = { ok: true; base64: string; messageHash: string; tag: string; lastValidBlockHeight: number; genesisHash: string } | { ok: false; code: PredictErrorCode };

async function compileTagged(connection: Connection, feePayer: PublicKey, instructions: TransactionInstruction[]): Promise<Built> {
  // The genesis hash the wall saw this node answer: the answer carries it, and bytes from a node the wall never passed are
  // never built (and the ticket refuses to sign without Devnet's).
  const genesisHash = walledGenesis(connection);
  if (genesisHash === null) return fail("not_devnet");
  const compiled = await compile(connection, feePayer, instructions);
  const tag = predictTag(compiled.transaction);
  if (tag === null) return fail("switched_off");
  return {
    ok: true,
    base64: Buffer.from(compiled.transaction.serialize()).toString("base64"),
    messageHash: messageHashOf(compiled.transaction.message.serialize()),
    tag,
    lastValidBlockHeight: compiled.lastValidBlockHeight,
    genesisHash,
  };
}

export async function buildTrade(input: BuildRequest, who: TradeCaller, now: Date = new Date()): Promise<TradeAnswer<BuildAnswer>> {
  const fund = predictKey("fund");
  if (!predictRelayConfigured() || fund === null) return fail("switched_off");
  const wallet = walletKey(input.wallet);
  if (wallet === null || wallet.equals(fund.publicKey)) return fail("invalid_request");
  if (input.action === "buy") return buildBuy(input, wallet, fund.publicKey, who, now);
  if (input.action === "sell") return buildSell(input, wallet, fund.publicKey, who, now);
  return buildClaim(input, wallet, fund.publicKey, who, now);
}

/** Whether the wallet picked in this market through PNL's relay (a pick that can still land or did). */
async function pickedThroughPnl(wallet: string, marketId: string): Promise<boolean> {
  const row = await db().predictTrade.findFirst({ where: { wallet, marketId, kind: "buy", source: "relay", state: { in: ["pending", "landed", "booked"] } }, select: { id: true } });
  return row !== null;
}

type BuiltBuy = Extract<Built, { ok: true }> & { pnlRent: bigint };

async function buildBuy(input: Extract<BuildRequest, { action: "buy" }>, wallet: PublicKey, feePayer: PublicKey, who: TradeCaller, now: Date): Promise<TradeAnswer<BuildAnswer>> {
  const amount = BigInt(input.amount);
  const minOut = BigInt(input.minOut);
  const paused = await picksPaused();
  if (paused !== null) return fail(paused);
  const found = await openMarketOf(input.market, now);
  if (!found.ok) return found;
  const { row, market } = found;
  // PNL's fund wallet pays every pick's network fee, so only for a wallet a human vouched for through the fund call
  // (one check a week): a script's thousand fresh wallets get nothing paid.
  if (!(await walletChecked(wallet.toBase58(), now))) return fail("check_needed");
  const tooMuch = amountCode(amount, row);
  if (tooMuch !== null) return fail(tooMuch);
  const quote = quoteView(row, input.side, amount, market, now);
  if (quote === null) return fail("amount_too_small");
  const estimate = BigInt(quote.tokensOut);
  // The visitor's minimum is the price they accepted; below today's estimate the engine would refuse it anyway. Far
  // below it, the server's own ceiling: a minimum of almost nothing would take any price.
  if (estimate < minOut || minOut * 10_000n < estimate * BigInt(10_000 - MAX_SLIPPAGE_BPS)) return fail("price_moved");

  const built = await withDevnet("trade", async (connection): Promise<BuiltBuy | { ok: false; code: PredictErrorCode }> => {
    // One read: the wallet's test dollars, whether its two outcome accounts exist, and its own SOL.
    const accounts = [ata(COLLATERAL, wallet), ata(market.yesMint, wallet), ata(market.noMint, wallet), wallet];
    const [dollars, yes, no, own] = await connection.getMultipleAccountsInfo(accounts, "confirmed");
    if ((dollars === null || dollars === undefined ? 0n : unpackAccount(accounts[0]!, dollars).amount) < amount) return fail("not_enough_funds");
    const rent = BigInt((yes ? 0 : 1) + (no ? 0 : 1)) * TOKEN_ACCOUNT_RENT_LAMPORTS;
    const visitorPays = rent > 0n && BigInt(own?.lamports ?? 0) >= rent + VISITOR_SOL_CUSHION;
    const instructions = await buyInstructions(connection, { market, wallet, side: input.side, amountIn: amount, minOut, feePayer, rentPayer: visitorPays ? wallet : feePayer });
    const tagged = await compileTagged(connection, feePayer, instructions);
    return tagged.ok ? { ...tagged, pnlRent: visitorPays ? 0n : rent } : tagged;
  });
  if (!built.ok) return fail(wallCode(built.reason));
  if (!built.value.ok) return built.value;
  const { base64, messageHash, tag, lastValidBlockHeight, genesisHash, pnlRent } = built.value;
  const answer: BuildAnswer = { transaction: base64, tag, lastValidBlockHeight, network: PREDICT_NETWORK, genesisHash, quote: { ...quote, minOut: minOut.toString() } };

  // Recorded BEFORE the bytes leave: send.ts refuses bytes without their build row.
  let id: string;
  try {
    id = (
      await db().predictTrade.create({
        data: {
          marketId: row.id, kind: "buy", wallet: wallet.toBase58(), walletKind: input.walletKind, side: input.side, amountInMicro: amount, minOutMicro: minOut,
          messageHash, state: "built", refCode: input.ref ?? null, lastValidBlockHeight: BigInt(lastValidBlockHeight),
          callerHash: who.caller, networkHash: who.network, rentLamports: pnlRent, signedIn: who.sessionWallet === wallet.toBase58(),
          // The ration below counts this row by the same clock it counts the others with.
          createdAt: now,
        },
        select: { id: true },
      })
    ).id;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // The same message built twice in one blockhash: the first row stands, and only if it is this very request (a
    // different referral code or wallet kind must never ride on someone else's build).
    const first = await db().predictTrade.findUnique({ where: { messageHash }, select: { state: true, refCode: true, walletKind: true } });
    if (first === null || first.state !== "built" || first.refCode !== (input.ref ?? null) || first.walletKind !== input.walletKind) return fail("expired");
    return { ok: true, value: answer };
  }
  if (pnlRent > 0n) {
    const code = await rentRationCode(who, now);
    if (code !== null) {
      // Never sent: the row goes, so these bytes can never be sent either (send.ts finds no build row). Only while it
      // is still unsent: a twin request may have handed out the same bytes and their send stored the signature; then
      // the send's own count at everybody's level stands.
      await db().predictTrade.deleteMany({ where: { id, state: "built", signature: null } });
      return fail(code);
    }
  }
  return { ok: true, value: answer };
}

/**
 * A sell while picks are open: shares of `side` back to the market for test dollars, at no less than the visitor's
 * minimum. PNL's fund wallet pays its network fee and never any rent, so:
 *   - only a wallet that picked in this market through PNL sells through it (as for a claim: shares moved to fresh
 *     wallets must never become fees PNL pays), and it sells no more shares than it holds on chain right now;
 *   - the accounts the swap names are created by the WALLET if missing (engine.ts); a wallet without the SOL for that
 *     rent is refused (`sell_needs_sol`). One that picked through PNL holds them all, so this is the rare case;
 *   - it pauses with picks, and its send counts in the picks' rations and in-flight lock (send.ts);
 *   - the price guard is a buy's: below today's estimate, or more than 5% under it, is `price_moved`.
 * Recorded as kind `sell` before the bytes leave; booked only from the finalized transaction's own balances (book.ts).
 */
async function buildSell(input: Extract<BuildRequest, { action: "sell" }>, wallet: PublicKey, feePayer: PublicKey, who: TradeCaller, now: Date): Promise<TradeAnswer<BuildAnswer>> {
  const shares = BigInt(input.amount);
  const minOut = BigInt(input.minOut);
  const paused = await picksPaused();
  if (paused !== null) return fail(paused);
  const found = await openMarketOf(input.market, now);
  if (!found.ok) return found;
  const { row, market } = found;
  const owner = wallet.toBase58();
  if (!(await pickedThroughPnl(owner, row.id))) return fail("not_enough_shares");
  const quote = sellQuoteView(row, input.side, shares, market, now);
  if (quote === null) return fail("amount_too_small");
  const estimate = BigInt(quote.dollarsOut);
  if (estimate < minOut || minOut * 10_000n < estimate * BigInt(10_000 - MAX_SLIPPAGE_BPS)) return fail("price_moved");

  const built = await withDevnet("trade", async (connection): Promise<Built> => {
    // One read: the shares held, whether the other side's and the dollar accounts exist, and the wallet's own SOL.
    const sold = input.side === "yes" ? market.yesMint : market.noMint;
    const other = input.side === "yes" ? market.noMint : market.yesMint;
    const accounts = [ata(sold, wallet), ata(other, wallet), ata(COLLATERAL, wallet), wallet];
    const [held, otherInfo, dollars, own] = await connection.getMultipleAccountsInfo(accounts, "confirmed");
    const holds = held === null || held === undefined ? 0n : unpackAccount(accounts[0]!, held).amount;
    if (holds < shares) return fail("not_enough_shares");
    if (shares < MIN_SELL_SHARES_MICRO && shares !== holds) return fail("amount_too_small");
    const rent = BigInt((otherInfo ? 0 : 1) + (dollars ? 0 : 1)) * TOKEN_ACCOUNT_RENT_LAMPORTS;
    if (rent > 0n && BigInt(own?.lamports ?? 0) < rent + VISITOR_SOL_CUSHION) return fail("sell_needs_sol");
    const instructions = await sellInstructions(connection, { market, wallet, side: input.side, sharesIn: shares, minOut });
    return compileTagged(connection, feePayer, instructions);
  });
  if (!built.ok) return fail(wallCode(built.reason));
  if (!built.value.ok) return built.value;
  const { base64, messageHash, tag, lastValidBlockHeight, genesisHash } = built.value;
  const answer: BuildAnswer = { transaction: base64, tag, lastValidBlockHeight, network: PREDICT_NETWORK, genesisHash, quote: { ...quote, minOut: minOut.toString() } };

  // Recorded BEFORE the bytes leave: send.ts refuses bytes without their build row.
  try {
    await db().predictTrade.create({
      data: {
        marketId: row.id, kind: "sell", wallet: owner, walletKind: input.walletKind, side: input.side, amountInMicro: shares, minOutMicro: minOut,
        messageHash, state: "built", lastValidBlockHeight: BigInt(lastValidBlockHeight), callerHash: who.caller, networkHash: who.network,
        rentLamports: 0n, signedIn: who.sessionWallet === owner, createdAt: now,
      },
      select: { id: true },
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    // The same message built twice in one blockhash: the first row stands, only for this very request.
    const first = await db().predictTrade.findUnique({ where: { messageHash }, select: { state: true, kind: true, walletKind: true } });
    if (first === null || first.state !== "built" || first.kind !== "sell" || first.walletKind !== input.walletKind) return fail("expired");
  }
  return { ok: true, value: answer };
}

/**
 * A claim is never rationed and never paused by the floor: a winner can always collect. A winner is a wallet that
 * picked in this market through PNL; nobody else's claim is paid for (a
 * micro-token moved to fresh wallets would make each of them a fee and a rent PNL pays). The accounts a claim opens
 * are closed by it and their rent goes to the claimant, so PNL pays that rent only once per wallet and market, and
 * only when the wallet cannot (a wallet that picked through PNL already holds them; this is the rare case).
 */
async function buildClaim(input: Extract<BuildRequest, { action: "claim" }>, wallet: PublicKey, feePayer: PublicKey, who: TradeCaller, now: Date): Promise<TradeAnswer<BuildAnswer>> {
  const found = await marketOf(input.market);
  if (!found.ok) return found;
  const { row, market } = found;
  const winning: PredictSide | null = market.resolved ? (market.winningSide === 1 ? "yes" : market.winningSide === 2 ? "no" : null) : null;
  if (winning === null) return fail("not_resolved");
  const owner = wallet.toBase58();
  // Through PNL means its relay: a buy discovery found on chain (source `sweep`) was made straight through the engine,
  // by a wallet that paid its own way in, and gets no claim paid for (otherwise any number
  // of 1-micro direct buys from fresh wallets become claims whose fee and rent PNL's fund wallet pays).
  if (!(await pickedThroughPnl(owner, row.id))) return fail("nothing_to_claim");
  const winningMint = winning === "yes" ? market.yesMint : market.noMint;

  type BuiltClaim = Extract<Built, { ok: true }> & { pnlRent: bigint };
  const built = await withDevnet("trade", async (connection): Promise<BuiltClaim | { ok: false; code: PredictErrorCode }> => {
    const accounts = [ata(market.yesMint, wallet), ata(market.noMint, wallet), ata(COLLATERAL, wallet), wallet];
    const [yes, no, dollars, own] = await connection.getMultipleAccountsInfo(accounts, "confirmed");
    const winningInfo = winning === "yes" ? yes : no;
    const held = winningInfo === null || winningInfo === undefined ? 0n : unpackAccount(ata(winningMint, wallet), winningInfo).amount;
    if (held <= 0n) return fail("nothing_to_claim");
    const rent = BigInt((yes ? 0 : 1) + (no ? 0 : 1) + (dollars ? 0 : 1)) * TOKEN_ACCOUNT_RENT_LAMPORTS;
    const visitorPays = rent > 0n && BigInt(own?.lamports ?? 0) >= rent + VISITOR_SOL_CUSHION;
    const pnlRent = visitorPays ? 0n : rent;
    if (pnlRent > 0n) {
      const paidBefore = await db().predictTrade.count({
        where: {
          wallet: owner, marketId: row.id, kind: "claim", rentLamports: { gt: 0n },
          OR: [{ state: { in: ["pending", "landed", "booked"] } }, { state: "built", createdAt: { gt: new Date(now.getTime() - BUILT_LIFE_MS) } }],
        },
      });
      if (paidBefore > 0) return fail("claim_needs_sol");
    }
    const instructions = await claimInstructions(connection, { market, wallet, feePayer, rentPayer: visitorPays ? wallet : feePayer });
    const tagged = await compileTagged(connection, feePayer, instructions);
    return tagged.ok ? { ...tagged, pnlRent } : tagged;
  });
  if (!built.ok) return fail(wallCode(built.reason));
  if (!built.value.ok) return built.value;
  const { base64, messageHash, tag, lastValidBlockHeight, genesisHash, pnlRent } = built.value;

  await db().predictTrade.createMany({
    data: [
      {
        marketId: row.id, kind: "claim", wallet: owner, walletKind: input.walletKind, side: winning, messageHash, state: "built", lastValidBlockHeight: BigInt(lastValidBlockHeight),
        callerHash: who.caller, networkHash: who.network, rentLamports: pnlRent, signedIn: who.sessionWallet === owner, createdAt: now,
      },
    ],
    skipDuplicates: true,
  });
  return { ok: true, value: { transaction: base64, tag, lastValidBlockHeight, network: PREDICT_NETWORK, genesisHash, quote: null } };
}

// ---------------------------------------------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------------------------------------------

export async function tradeStatus({ signature }: StatusRequest): Promise<TradeAnswer<StatusAnswer>> {
  const settled = await settlePending(signature);
  if (settled === null) return fail("not_prepared_here");
  let state = settled.state;
  if (state === "landed") state = (await bookLanded(signature))?.state ?? "landed";
  const kind = settled.kind === "buy" || settled.kind === "sell" || settled.kind === "claim" ? settled.kind : null;
  if (state !== "booked") return { ok: true, value: { state: state === "failed" ? "failed" : "pending", kind, position: null } };
  const trade = await db().predictTrade.findUnique({ where: { signature }, select: { wallet: true, marketId: true, side: true } });
  if (trade === null) return { ok: true, value: { state: "booked", kind, position: null } };
  // The booked view only: the ticket's confirmation must not wait on another node read.
  const positions = await positionsFor(trade.wallet, [trade.marketId], null);
  const sameSide = positions.find((one) => one.side === trade.side) ?? null;
  // A sell answers the side it sold, or nothing once that side is sold to zero.
  const position = kind === "sell" ? sameSide : (sameSide ?? positions[0] ?? null);
  return { ok: true, value: { state: "booked", kind, position } };
}

// ---------------------------------------------------------------------------------------------------------------
// positions
// ---------------------------------------------------------------------------------------------------------------

const POSITION_MARKETS = 100;

export async function positionsOf(input: PositionsRequest): Promise<TradeAnswer<PositionsAnswer>> {
  const wallet = walletKey(input.wallet);
  if (wallet === null) return fail("invalid_request");
  // The markets most recently booked first (never an arbitrary hundred).
  const traded = await db().predictTrade.groupBy({
    by: ["marketId"],
    where: { wallet: wallet.toBase58(), state: "booked" },
    _max: { bookedAt: true },
    orderBy: { _max: { bookedAt: "desc" } },
    take: POSITION_MARKETS,
  });
  const marketIds = traded.map((row) => row.marketId);
  if (marketIds.length === 0) return { ok: true, value: { positions: [] } };
  const markets = await db().predictMarket.findMany({ where: { id: { in: marketIds } }, select: { id: true, yesMint: true, noMint: true } });
  // One node read for every outcome account the wallet could hold; without an answer, the booked figures stand.
  const accounts = markets.flatMap((market) => [market.yesMint, market.noMint]).filter((mint): mint is string => mint !== null).map((mint) => ata(new PublicKey(mint), wallet));
  // The newest booked trade is part of the cache's key: a trade booked since the last read always reads the chain again.
  const newest = traded.reduce((max, row) => Math.max(max, row._max.bookedAt?.getTime() ?? 0), 0);
  const balances = await walletBalances(wallet, accounts, `${traded.length}:${newest}`);
  return { ok: true, value: { positions: await positionsFor(wallet.toBase58(), marketIds, balances === null ? null : { wallet, balances }) } };
}

/**
 * A wallet's outcome balances, shared for POSITIONS_CACHE_MS per wallet, account set and `booked` (the wallet's booked
 * trades as of the ask): an anonymous caller asking again and again costs one node read, not one per press, and a
 * trade booked since the last read is never answered from it. A failed read is never kept.
 */
const POSITIONS_CACHE_MS = 20_000;
const balanceReads = new Map<string, { at: number; read: Promise<Map<string, bigint> | null> }>();

function walletBalances(wallet: PublicKey, accounts: PublicKey[], booked: string): Promise<Map<string, bigint> | null> {
  const key = `${wallet.toBase58()}:${accounts.length}:${accounts.at(-1)?.toBase58() ?? ""}:${booked}`;
  const now = Date.now();
  const hit = balanceReads.get(key);
  if (hit !== undefined && now - hit.at < POSITIONS_CACHE_MS) return hit.read;
  const read = withDevnet("trade", async (connection) => {
    const balances = new Map<string, bigint>();
    // A node answers at most 100 accounts a call.
    for (let start = 0; start < accounts.length; start += 100) {
      const chunk = accounts.slice(start, start + 100);
      const infos = await connection.getMultipleAccountsInfo(chunk, "confirmed");
      infos.forEach((info, index) => {
        const account = chunk[index]!;
        balances.set(account.toBase58(), info === null ? 0n : unpackAccount(account, info).amount);
      });
    }
    return balances;
  }).then((answer) => (answer.ok ? answer.value : null));
  if (balanceReads.size >= 512) balanceReads.clear();
  balanceReads.set(key, { at: now, read });
  void read.then((value) => {
    if (value === null) balanceReads.delete(key);
  });
  return read;
}

/**
 * The shares and cost booked on one side, in chain order: a buy adds what it paid and got; a sell takes its shares off
 * and lowers the cost in proportion to the shares it sold (cost × remaining / before), never below zero. A booked
 * sell's own columns carry the wallet's change as a buyer counts it: shares in as negative tokens out, dollars out as
 * negative dollars in (book.ts).
 */
function bookedOnSide(trades: { kind: string; tokensOutMicro: bigint | null; usdcInMicro: bigint | null }[]): { cost: bigint; booked: bigint } {
  let cost = 0n;
  let booked = 0n;
  for (const trade of trades) {
    if (trade.kind === "buy") {
      cost += trade.usdcInMicro ?? 0n;
      booked += trade.tokensOutMicro ?? 0n;
    } else if (trade.kind === "sell") {
      const sold = -(trade.tokensOutMicro ?? 0n);
      const remaining = booked > sold ? booked - sold : 0n;
      if (booked > 0n) cost = (cost * remaining) / booked;
      booked = remaining;
    }
  }
  return { cost, booked };
}

/**
 * Positions of one wallet in the given markets from its booked trades; with `chain`, the tokens held come from the
 * chain (it also sees trades the routes never booked), and the booked trades give the cost. A side sold to zero is
 * not listed.
 */
async function positionsFor(wallet: string, marketIds: string[], chain: { wallet: PublicKey; balances: Map<string, bigint> } | null): Promise<PredictPosition[]> {
  const [markets, trades, decisions] = await Promise.all([
    db().predictMarket.findMany({ where: { id: { in: marketIds } }, select: { id: true, slug: true, question: true, yesMint: true, noMint: true } }),
    db().predictTrade.findMany({
      where: { wallet, marketId: { in: marketIds }, state: "booked" },
      select: { marketId: true, kind: true, side: true, tokensOutMicro: true, usdcInMicro: true, claimPaidMicro: true },
      // Chain order: the slot a trade landed in, then when it was booked.
      orderBy: [{ slot: "asc" }, { bookedAt: "asc" }, { createdAt: "asc" }],
    }),
    db().predictDecision.findMany({ where: { marketId: { in: marketIds } }, select: { marketId: true, side: true, resolvedAt: true } }),
  ]);
  const outcome = new Map(decisions.filter((row) => row.resolvedAt !== null).map((row) => [row.marketId, row.side]));
  const out: PredictPosition[] = [];
  for (const market of markets) {
    const claims = trades.filter((trade) => trade.marketId === market.id && trade.kind === "claim");
    const claimed = claims.length > 0;
    const received = claims.reduce((sum, trade) => sum + (trade.claimPaidMicro ?? 0n), 0n);
    const winning = outcome.get(market.id) ?? null;
    for (const side of ["yes", "no"] as const) {
      const { cost, booked } = bookedOnSide(trades.filter((trade) => trade.marketId === market.id && trade.side === side));
      const mint = side === "yes" ? market.yesMint : market.noMint;
      const held = chain !== null && mint !== null ? (chain.balances.get(ata(new PublicKey(mint), chain.wallet).toBase58()) ?? 0n) : claimed ? 0n : booked;
      if (held === 0n && cost === 0n) continue;
      const status: PredictPosition["status"] = winning === null ? "open" : side !== winning ? "lost" : claimed && held === 0n ? "claimed" : "claimable";
      out.push({
        market: market.id,
        slug: market.slug,
        question: market.question,
        side,
        tokens: held.toString(),
        cost: cost.toString(),
        status,
        // A winning token pays one test dollar.
        claimable: status === "claimable" ? held.toString() : "0",
        ...(status === "claimed" ? { received: received.toString() } : {}),
      });
    }
  }
  return out;
}
