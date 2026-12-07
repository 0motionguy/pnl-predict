import "server-only";

import { randomUUID } from "node:crypto";

import { PublicKey } from "@solana/web3.js";

import { db } from "@/lib/db";
import { describeFailure } from "@/lib/errors";
import { acquireLease } from "@/lib/network/lease";
import { log } from "@/lib/observability/log";

import { bookLanded } from "./book";
import { storeCoins } from "./coins";
import { discoverTrades } from "./discover";
import { marketState, readMarket } from "./engine";
import { sendStoredCreate } from "./operator";
import { predictEnv } from "./port/env";
import { predictPartOn } from "./port/switches";
import { takeDueReadings, takeInterimReadings } from "./result";
import { settlePending } from "./send";
import { withDevnet } from "./wall";

/**
 * PREDICT'S BACKGROUND LOOP, inside the app: one leased loop on the server process that holds the keys, a tick a
 * minute, every tick small and bounded (heavy work there would slow everything else the process serves):
 *
 *   states   a listed market whose picks closed moves to `closed` (one statement)
 *   prices   the YES price of at most eight open markets, from the chain, stored once a minute (PredictPrice) and on
 *            the market row the public reads serve
 *   discover two markets' finalized signatures from where they last stopped: a trade PNL's routes never saw (a wallet
 *            that sent its own, anyone trading the engine directly) becomes a landed trade to book (discover.ts)
 *   sweep    at most 25 trades: a pending one is settled by a finalized read (send.ts), a landed one is booked once
 *            from its own balances (book.ts); a trade booking held stays landed and is tried again next tick
 *   readings each market's start reading at its close and its end reading at its observation time, every subject in
 *            the same minute, insert-once, retried each tick for the frozen grace (result.ts)
 *   interim  while a market is measured, a provisional reading of every subject every 2 min (round) or 15 min (24h),
 *            never within a minute of the end reading; shown as "so far, not final", never read by the decision
 *   creates  a stored create whose blockhash still lives is sent again, the same bytes (the chain takes it once); the
 *            operator's `open` lists the market once a finalized read shows it
 *   resolves the same for a stored resolve; the operator's `settle` records it once a finalized read shows it
 *
 * The rounds join this loop next. THREE LOCKS: the process is armed by
 * the host's PNL_PREDICT_ENABLED=1 (read at start, never changed by code); each tick asks Config `predict.on` for the
 * word `worker`; one process leads at a time (the lease), because two copies of the app can run at once during a
 * release.
 */

const LEASE = "pnl.predict.worker.lease";
export const PREDICT_TICK_MS = 60_000;
const LEASE_MS = 3 * PREDICT_TICK_MS;
/** No pass starts, and no row inside one, after this much of a tick: one node call (8 s a node) may still run on. */
const TICK_BUDGET_MS = 75_000;
const MAX_PRICED = 8;
const MAX_SWEPT = 25;
const MAX_RESENT = 4;
const MAX_READ = 4;
/** A send younger than this is left to the ticket's own status calls. */
const SWEEP_AFTER_MS = 20_000;
const STATE = "__pnlPredictLoop";

type Loop = { owner: string; timer: ReturnType<typeof setInterval>; busy: boolean; stopped: boolean };
const host = globalThis as typeof globalThis & { [STATE]?: Loop };

/** Whether this process was started to run the loop: the host's environment alone. */
export const predictLoopArmed = (): boolean => predictEnv().enabled;

const minuteOf = (now: Date): Date => new Date(Math.floor(now.getTime() / 60_000) * 60_000);

/** Listed markets whose picks closed. */
export async function moveStates(now: Date): Promise<number> {
  const closed = await db().predictMarket.updateMany({ where: { status: "open", closesAt: { lte: now } }, data: { status: "closed" } });
  return closed.count;
}

/** The YES price of the open markets read longest ago, one walled read each. */
export async function storePrices(now: Date, deadline = Number.POSITIVE_INFINITY): Promise<number> {
  const markets = await db().predictMarket.findMany({
    where: { status: "open", closesAt: { gt: now }, yesMint: { not: null } },
    orderBy: [{ priceReadAt: { sort: "asc", nulls: "first" } }],
    take: MAX_PRICED,
    select: { id: true, marketAddress: true },
  });
  let stored = 0;
  const at = minuteOf(now);
  for (const market of markets) {
    if (Date.now() > deadline) break;
    const read = await withDevnet("operator", (connection) => readMarket(connection, new PublicKey(market.marketAddress)));
    if (!read.ok || read.value === null) continue;
    const yes = marketState(read.value, Math.floor(now.getTime() / 1000)).yes;
    if (!Number.isFinite(yes) || yes < 0 || yes > 1) continue;
    await db().predictPrice.createMany({ data: [{ marketId: market.id, at, yes }], skipDuplicates: true });
    await db().predictMarket.update({ where: { id: market.id }, data: { priceYes: yes, priceReadAt: now } });
    stored += 1;
  }
  return stored;
}

/**
 * Pending trades settled, landed ones booked: what the ticket's own status calls did not finish. The trade looked at
 * longest ago goes first and every trade looked at is stamped, so one the sweep cannot settle or book yet (a held
 * booking, a node that keeps no history) moves to the back instead of holding the front for good; one trade that
 * throws is logged and the sweep goes on.
 */
export async function sweepTrades(now: Date, deadline = Number.POSITIVE_INFINITY): Promise<{ settled: number; booked: number }> {
  const rows = await db().predictTrade.findMany({
    where: { OR: [{ state: "pending", sentAt: { lte: new Date(now.getTime() - SWEEP_AFTER_MS) } }, { state: "landed" }] },
    orderBy: [{ checkedAt: { sort: "asc", nulls: "first" } }, { sentAt: "asc" }],
    take: MAX_SWEPT,
    select: { id: true, signature: true, state: true },
  });
  let settled = 0;
  let booked = 0;
  for (const row of rows) {
    if (Date.now() > deadline) break;
    await db().predictTrade.update({ where: { id: row.id }, data: { checkedAt: now } });
    if (row.signature === null) continue;
    try {
      let state = row.state;
      if (state === "pending") {
        const moved = await settlePending(row.signature);
        if (moved !== null && moved.state !== "pending") settled += 1;
        state = moved?.state ?? state;
      }
      if (state === "landed") {
        const done = await bookLanded(row.signature);
        if (done?.state === "booked") booked += 1;
      }
    } catch (error) {
      log("error", "predict.loop", { event: "sweep_trade_failed", trade: row.id, detail: describeFailure(error) });
    }
  }
  return { settled, booked };
}

/**
 * Stored creates whose blockhash still lives, sent again: identical bytes, so at most one ever lands. Only while the
 * switch has `create` (the operator's word for opening markets); a create whose blockhash is
 * gone is left to the operator and never takes a place in the queue.
 */
export async function resendCreates(deadline = Number.POSITIVE_INFINITY): Promise<number> {
  if (!(await predictPartOn("create"))) return 0;
  const height = await withDevnet("operator", (connection) => connection.getBlockHeight("confirmed"));
  if (!height.ok) return 0;
  const drafts = await db().predictMarket.findMany({
    where: {
      status: "draft", createSignature: { not: null }, createTransactionBase64: { not: null },
      OR: [{ createLastValidBlockHeight: null }, { createLastValidBlockHeight: { gte: BigInt(height.value) } }],
    },
    orderBy: [{ updatedAt: "asc" }],
    take: MAX_RESENT,
    select: { id: true, createTransactionBase64: true },
  });
  let sent = 0;
  for (const draft of drafts) {
    if (Date.now() > deadline) break;
    const answer = await sendStoredCreate(Buffer.from(draft.createTransactionBase64!, "base64"));
    if (answer.ok) sent += 1;
  }
  return sent;
}

/**
 * Stored resolves whose blockhash still lives, sent again: identical bytes, so the chain takes one. Only while the switch
 * has `resolve`; one whose blockhash is gone is left to the operator's `settle`, which clears it on a finalized read.
 */
export async function resendResolves(deadline = Number.POSITIVE_INFINITY): Promise<number> {
  if (!(await predictPartOn("resolve"))) return 0;
  const height = await withDevnet("operator", (connection) => connection.getBlockHeight("confirmed"));
  if (!height.ok) return 0;
  const stored = await db().predictDecision.findMany({
    where: {
      resolvedAt: null, resolveSignature: { not: null }, resolveTransactionBase64: { not: null },
      OR: [{ resolveLastValidBlockHeight: null }, { resolveLastValidBlockHeight: { gte: BigInt(height.value) } }],
    },
    orderBy: [{ decidedAt: "asc" }],
    take: MAX_RESENT,
    select: { marketId: true, resolveTransactionBase64: true },
  });
  // Only for a market still waiting on its result: a void or resolved one is never sent a resolve again.
  const waiting = new Set(
    (await db().predictMarket.findMany({ where: { id: { in: stored.map((decision) => decision.marketId) }, status: "awaiting_verification" }, select: { id: true } })).map((market) => market.id),
  );
  let sent = 0;
  for (const decision of stored) {
    if (Date.now() > deadline) break;
    if (!waiting.has(decision.marketId)) continue;
    const answer = await sendStoredCreate(Buffer.from(decision.resolveTransactionBase64!, "base64"));
    if (answer.ok) sent += 1;
  }
  return sent;
}

/** One tick: nothing while the word is off or another process leads. A failed pass is said and never stops the next. */
export async function runPredictLoop(state: Pick<Loop, "owner">, now = new Date()): Promise<"off" | "not_leader" | "ran"> {
  if (!(await predictPartOn("worker"))) return "off";
  if (!(await acquireLease(state.owner, now, LEASE_MS, LEASE))) return "not_leader";
  // The tick stops starting work well inside its lease: nodes that hang must not let a tick outlive it and a second
  // leader start beside it.
  const deadline = Date.now() + TICK_BUDGET_MS;
  const passes: [name: string, run: () => Promise<unknown>][] = [
    ["states", () => moveStates(now)],
    ["readings", () => takeDueReadings(now, deadline, MAX_READ)],
    ["interim", () => takeInterimReadings(now, deadline)],
    ["prices", () => storePrices(now, deadline)],
    // The coins a listed market races against: price and 24h change for the screens, once every five minutes (coins.ts).
    ["coins", () => storeCoins(now, deadline)],
    ["discover", () => discoverTrades(now, deadline)],
    ["sweep", () => sweepTrades(now, deadline)],
    ["creates", () => resendCreates(deadline)],
    ["resolves", () => resendResolves(deadline)],
  ];
  for (const [name, run] of passes) {
    if (Date.now() > deadline) {
      log("warn", "predict.loop", { event: "tick_budget_spent", skipped: name });
      break;
    }
    try {
      await run();
    } catch (error) {
      log("error", "predict.loop", { event: "pass_failed", pass: name, detail: describeFailure(error) });
    }
  }
  return "ran";
}

export function startPredictLoop(): boolean {
  if (!predictLoopArmed() || host[STATE]) return false;
  const state = { owner: randomUUID(), busy: false, stopped: false } as Loop;
  const tick = async () => {
    if (state.busy || state.stopped) return;
    state.busy = true;
    try {
      await runPredictLoop(state);
    } catch (error) {
      log("error", "predict.loop", { event: "tick_failed", detail: describeFailure(error) });
    } finally {
      state.busy = false;
    }
  };
  state.timer = setInterval(() => void tick(), PREDICT_TICK_MS);
  state.timer.unref?.();
  host[STATE] = state;
  void tick();
  return true;
}

export function stopPredictLoop(): void {
  const state = host[STATE];
  if (!state) return;
  state.stopped = true;
  clearInterval(state.timer);
  delete host[STATE];
}
