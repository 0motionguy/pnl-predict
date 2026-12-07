import "server-only";

import { createAssociatedTokenAccountIdempotentInstruction, createTransferCheckedInstruction, getAssociatedTokenAddressSync, unpackAccount } from "@solana/spl-token";
import { ComputeBudgetProgram, TransactionMessage, VersionedTransaction, type Connection, type Keypair, type PublicKey } from "@solana/web3.js";
import bs58 from "bs58";

import { SITE_ORIGIN } from "@/content/origin";
import { db } from "@/lib/db";
import { env as appEnv } from "@/lib/env";
import { log } from "@/lib/observability/log";
import { MICRO_PER_DOLLAR, TEST_USDC_DECIMALS, type FundAnswer, type FundRequest, type PredictErrorCode } from "@/lib/predict/contract";
import { readBoundedJsonResponse } from "@/lib/response-body";

import { COLLATERAL } from "./engine";
import { predictKey } from "./port/keys";
import { broadcast, walletKey } from "./relay";
import { devnetNode, withDevnet } from "./wall";
import { fundLamports, wallCode, type TradeAnswer } from "./trade";

/**
 * TEST FUNDS FOR A WALLET THAT ASKS (the one Predict call that gives something out). Devnet test dollars only; nothing here can reach SOL or a real dollar.
 *
 *   1. a human check (Cloudflare Turnstile, the same check the app asks elsewhere);
 *   2. rations that survive a restart, counted from Predict's own funding rows: one funding per wallet an hour, five
 *      per caller (an IPv6 /64 or one IPv4 address, hashed) and twenty per network (/48 or /24) a day, 200 over
 *      everybody an hour. A request reserves its row FIRST and counts after, so two requests racing for the same slot
 *      both refuse rather than both pass;
 *   3. a wallet that already holds enough for the largest pick is refused (`already_funded`);
 *   4. the engine team's faucet first (their money, 1,000 test dollars per wallet an hour; stage 0: it pays no SOL);
 *   5. only when the faucet SAYS no (a 4xx answer): 100 test dollars from PNL's fund wallet, at most 20 such top-ups
 *      an hour over everybody, counted the same way (the row is marked a PNL top-up first, then counted with itself).
 *      A faucet that does not answer is no refusal: its transfer may have landed, so the call answers `unanswered`
 *      and the next ask reads the wallet's balance first (never pay a wallet twice). The
 *      fund wallet signs ONE fixed shape here: create the wallet's test-dollar account if missing, then a checked
 *      transfer of the test-dollar mint. Nothing a caller sends shapes the transaction but the wallet address.
 *
 * Past a ceiling the call refuses (`funding_closed`) for the rest of the hour. Turning the word `fund` off stays the
 * operator's: no code writes a switch.
 */

const DOLLAR = MICRO_PER_DOLLAR;
export const FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";
const FAUCET_TIMEOUT_MS = 10_000;
const TURNSTILE_URL = "https://challenges.cloudflare.com/turnstile/v0/siteverify";
const TURNSTILE_TIMEOUT_MS = 8_000;
/** Neither answer is larger than a few hundred bytes. */
const ANSWER_BYTES = 4_096;
/** What PNL's fund wallet sends when the faucet refuses. */
export const TOP_UP_MICRO = 100n * DOLLAR;
/** A wallet holding this much can already make the largest pick of a 200-dollar seed (a quarter of it). */
export const ENOUGH_MICRO = 50n * DOLLAR;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
export const FUND_RATIONS = { perWalletHour: 1, perCallerDay: 5, perNetworkDay: 20, walletsPerHour: 200, topUpsPerHour: 20, topUpsPerDay: 60 } as const;
const LIVE = ["reserved", "sending", "sent"];
/**
 * A faucet that did not answer may still pay: its wallet's row holds the wallet for this long, so an immediate retry
 * cannot read a balance the faucet's transfer has not reached yet and get PNL's top-up on top.
 */
const UNANSWERED_HOLD_MS = 10 * 60_000;
/**
 * PNL's top-ups stop at this much fund SOL, well above the pick floor: each opens the wallet's test-dollar account at
 * the fund wallet's expense, and that rent must never be what pauses picks.
 */
export const TOP_UP_FLOOR_LAMPORTS = 1_000_000_000n;

const fail = (code: PredictErrorCode): { ok: false; code: PredictErrorCode } => ({ ok: false, code });
const ata = (mint: PublicKey, owner: PublicKey): PublicKey => getAssociatedTokenAddressSync(mint, owner, true);
const SITE_HOST = new URL(SITE_ORIGIN).hostname;

/**
 * The human check (Cloudflare Turnstile, plus the visitor's address and, in production, the site the widget
 * was solved on). Without a secret: refused in production, waved through elsewhere.
 */
async function humanVerified(token: string, ip: string | null): Promise<boolean> {
  const secret = appEnv.turnstileSecret();
  if (!secret) return !appEnv.isProduction();
  try {
    const body = new URLSearchParams({ secret, response: token });
    if (ip) body.set("remoteip", ip);
    const response = await fetch(TURNSTILE_URL, { method: "POST", body, redirect: "error", signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS) });
    const read = await readBoundedJsonResponse(response, ANSWER_BYTES, { signal: AbortSignal.timeout(TURNSTILE_TIMEOUT_MS) });
    if (!read.ok) return false;
    const data = read.value as { success?: unknown; hostname?: unknown };
    if (data.success !== true) return false;
    if (!appEnv.isProduction()) return true;
    return typeof data.hostname === "string" && (data.hostname === SITE_HOST || data.hostname.endsWith(`.${SITE_HOST}`));
  } catch {
    // A verification outage must not become an open door.
    return false;
  }
}

/** Reserve this request's funding row, then count the window with it: over the ration means refused, row and all. */
async function reserve(input: { wallet: string; walletKind: string; callerHash: string; networkHash: string }, now: Date): Promise<{ ok: true; id: string } | { ok: false; code: PredictErrorCode }> {
  const row = await db().predictFunding.create({
    data: { wallet: input.wallet, walletKind: input.walletKind, callerHash: input.callerHash, networkHash: input.networkHash, source: "none", amountMicro: 0n, state: "reserved", createdAt: now },
  });
  const live = { state: { in: LIVE } };
  const day = new Date(now.getTime() - DAY_MS);
  const hour = new Date(now.getTime() - HOUR_MS);
  const [wallet, caller, network, everybody] = await Promise.all([
    db().predictFunding.count({
      where: { wallet: input.wallet, OR: [{ ...live, createdAt: { gt: hour } }, { state: "unanswered", createdAt: { gt: new Date(now.getTime() - UNANSWERED_HOLD_MS) } }] },
    }),
    db().predictFunding.count({ where: { ...live, callerHash: input.callerHash, createdAt: { gt: day } } }),
    db().predictFunding.count({ where: { ...live, networkHash: input.networkHash, createdAt: { gt: day } } }),
    db().predictFunding.count({ where: { ...live, createdAt: { gt: hour } } }),
  ]);
  const code: PredictErrorCode | null =
    everybody > FUND_RATIONS.walletsPerHour
      ? "funding_closed"
      : wallet > FUND_RATIONS.perWalletHour || caller > FUND_RATIONS.perCallerDay || network > FUND_RATIONS.perNetworkDay
        ? "rate_limited"
        : null;
  if (code === null) return { ok: true, id: row.id };
  await settle(row.id, { state: "refused" });
  return fail(code);
}

const settle = (id: string, data: { state: string; source?: string; amountMicro?: bigint; signature?: string | null }) => db().predictFunding.update({ where: { id }, data });

async function balanceOf(connection: Connection, account: PublicKey): Promise<bigint> {
  const info = await connection.getAccountInfo(account, "confirmed");
  return info === null ? 0n : unpackAccount(account, info).amount;
}

/**
 * The engine team's faucet. Their answer's `amount` is in whole test dollars. `refused` is the faucet's own no (a 4xx
 * answer: its hourly limit, a wallet it will not pay); anything else (a timeout, a 5xx, a redirect, an answer that is
 * not one) is `unanswered`: its transfer may still land.
 */
type FaucetAnswer = { ok: true; signature: string; amountMicro: bigint } | { ok: false; kind: "refused" | "unanswered"; status: number };
async function fromFaucet(wallet: string): Promise<FaucetAnswer> {
  try {
    const response = await fetch(FAUCET_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet, role: "player" }),
      redirect: "error",
      signal: AbortSignal.timeout(FAUCET_TIMEOUT_MS),
    });
    if (response.status >= 400 && response.status < 500) {
      void response.body?.cancel().catch(() => {});
      return { ok: false, kind: "refused", status: response.status };
    }
    const read = await readBoundedJsonResponse(response, ANSWER_BYTES, { signal: AbortSignal.timeout(FAUCET_TIMEOUT_MS) });
    const data = (read.ok && typeof read.value === "object" && read.value !== null ? read.value : {}) as { signature?: unknown; amount?: unknown };
    if (!response.ok || typeof data.signature !== "string" || !/^[1-9A-HJ-NP-Za-km-z]{64,90}$/.test(data.signature)) return { ok: false, kind: "unanswered", status: response.status };
    const dollars = typeof data.amount === "number" && Number.isInteger(data.amount) && data.amount > 0 && data.amount <= 10_000 ? BigInt(data.amount) : 0n;
    return { ok: true, signature: data.signature, amountMicro: dollars * DOLLAR };
  } catch {
    return { ok: false, kind: "unanswered", status: 0 };
  }
}

/** The one transaction the fund wallet signs here: the wallet's test-dollar account if missing, then 100 test dollars. */
export function topUpTransaction(fund: Keypair, wallet: PublicKey, blockhash: string): VersionedTransaction {
  const from = ata(COLLATERAL, fund.publicKey);
  const to = ata(COLLATERAL, wallet);
  const message = new TransactionMessage({
    payerKey: fund.publicKey,
    recentBlockhash: blockhash,
    instructions: [
      ComputeBudgetProgram.setComputeUnitLimit({ units: 60_000 }),
      createAssociatedTokenAccountIdempotentInstruction(fund.publicKey, to, wallet, COLLATERAL),
      createTransferCheckedInstruction(from, COLLATERAL, to, fund.publicKey, TOP_UP_MICRO, TEST_USDC_DECIMALS),
    ],
  }).compileToV0Message();
  const transaction = new VersionedTransaction(message);
  transaction.sign([fund]);
  return transaction;
}

export async function fundWallet(input: FundRequest, context: { callerHash: string; networkHash: string; ip: string | null }, now: Date = new Date()): Promise<TradeAnswer<FundAnswer>> {
  const wallet = walletKey(input.wallet);
  const fund = predictKey("fund");
  if (wallet === null || (fund !== null && wallet.equals(fund.publicKey))) return fail("invalid_request");
  // The wall before the human check: a process that cannot reach Devnet spends no check and writes no row.
  const node = await devnetNode("trade");
  if (!node.ok) return fail(wallCode(node.reason));
  if (!(await humanVerified(input.turnstile, context.ip))) return fail("human_check_failed");

  const reserved = await reserve({ wallet: wallet.toBase58(), walletKind: input.walletKind, callerHash: context.callerHash, networkHash: context.networkHash }, now);
  if (!reserved.ok) return reserved;

  // Already funded: a read through the wall (a wallet that cannot be read is not funded blind).
  const held = await withDevnet("trade", (connection) => balanceOf(connection, ata(COLLATERAL, wallet)));
  if (!held.ok) {
    await settle(reserved.id, { state: "refused" });
    return fail(wallCode(held.reason));
  }
  if (held.value >= ENOUGH_MICRO) {
    await settle(reserved.id, { state: "already" });
    return { ok: true, value: { state: "already_funded", source: null, amount: "0", signature: null } };
  }

  const faucet = await fromFaucet(wallet.toBase58());
  if (faucet.ok) {
    await settle(reserved.id, { state: "sent", source: "faucet", amountMicro: faucet.amountMicro, signature: faucet.signature });
    log("info", "predict.fund", { event: "funded", source: "faucet", walletKind: input.walletKind });
    return { ok: true, value: { state: "sent", source: "faucet", amount: faucet.amountMicro.toString(), signature: faucet.signature } };
  }

  if (faucet.kind === "unanswered") {
    // No answer is no refusal: the faucet's transfer may land. The row stops counting toward the caller's and
    // everybody's rations but holds this wallet for ten minutes; the next ask after that reads its balance first.
    await settle(reserved.id, { state: "unanswered" });
    log("warn", "predict.fund", { event: "faucet_unanswered", faucetStatus: faucet.status });
    return fail("unanswered");
  }

  // The faucet said no (its hourly limit): PNL's own top-up, under its own ceiling and the fund wallet's SOL floor.
  if (fund === null) {
    await settle(reserved.id, { state: "refused" });
    return fail("funding_closed");
  }
  const lamports = await fundLamports();
  if (lamports === null || lamports < TOP_UP_FLOOR_LAMPORTS) {
    await settle(reserved.id, { state: "refused" });
    return fail(lamports === null ? "refused_by_network" : "funding_closed");
  }
  // Marked a PNL top-up FIRST, then counted with itself: concurrent requests cannot all pass the ceiling.
  await settle(reserved.id, { state: "reserved", source: "pnl" });
  const topUpsWhere = { source: "pnl", state: { in: LIVE } };
  const [topUps, topUpsToday] = await Promise.all([
    db().predictFunding.count({ where: { ...topUpsWhere, createdAt: { gt: new Date(now.getTime() - HOUR_MS) } } }),
    db().predictFunding.count({ where: { ...topUpsWhere, createdAt: { gt: new Date(now.getTime() - DAY_MS) } } }),
  ]);
  if (topUps > FUND_RATIONS.topUpsPerHour || topUpsToday > FUND_RATIONS.topUpsPerDay) {
    await settle(reserved.id, { state: "refused" });
    log("warn", "predict.fund", { event: "top_up_ceiling", faucetStatus: faucet.status });
    return fail("funding_closed");
  }
  // Signed ONCE, its signature stored, then the same bytes walk the nodes: a node that times out must never cause a
  // second, different transfer (the chain takes one signature once; two signatures would both pay).
  const prepared = await withDevnet("trade", async (connection) => {
    // The fund wallet's float runs dry: closed, never a half-built transfer.
    if ((await balanceOf(connection, ata(COLLATERAL, fund.publicKey))) < TOP_UP_MICRO) return null;
    return (await connection.getLatestBlockhash("confirmed")).blockhash;
  });
  if (!prepared.ok || prepared.value === null) {
    await settle(reserved.id, { state: "failed" });
    log("warn", "predict.fund", { event: "top_up_refused", reason: prepared.ok ? "float_low" : prepared.reason });
    return fail(prepared.ok ? "funding_closed" : wallCode(prepared.reason));
  }
  const transaction = topUpTransaction(fund, wallet, prepared.value);
  const signature = bs58.encode(transaction.signatures[0]!);
  await settle(reserved.id, { state: "sending", source: "pnl", amountMicro: TOP_UP_MICRO, signature });
  const sent = await withDevnet("trade", async (connection) => {
    const answer = await broadcast(connection, transaction.serialize());
    if (!answer.ok && answer.reason === "unanswered") throw new Error("unanswered");
    return answer;
  });
  if (!sent.ok || !sent.value.ok) {
    // Refused by the node, or no node answered: the row keeps its signature as `sending` for the operator report.
    log("warn", "predict.fund", { event: "top_up_unsettled", reason: sent.ok && !sent.value.ok ? sent.value.reason : "unanswered" });
    return fail("unanswered");
  }
  await settle(reserved.id, { state: "sent" });
  log("info", "predict.fund", { event: "funded", source: "pnl", walletKind: input.walletKind });
  return { ok: true, value: { state: "sent", source: "pnl", amount: TOP_UP_MICRO.toString(), signature } };
}
