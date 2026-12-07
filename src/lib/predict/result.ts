import "server-only";

import { createHash } from "node:crypto";

import type { PredictEvidence, PredictMarket } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { describeFailure } from "@/lib/errors";
import { log } from "@/lib/observability/log";
import { assetKeyOf, groupOf, isAssetKey, isMarketSubjectKey, isSubjectKey, type MarketSubjectKey, type PredictAsset, type PredictSide } from "@/lib/predict/contract";
import { readBoundedResponse } from "@/lib/response-body";

/**
 * THE RESULT SERVICE (the frozen rules: contract.ts `PredictRules`). PNL reads
 * each subject's all-time Hyperliquid perps PnL (`portfolio`, window `perpAllTime`, the last point of `pnlHistory`)
 * at the start of the measured window and again at its end, every subject of a market within the same minute, and
 * scores the change. What holds:
 *
 *   evidence   insert-once per market, subject and observation: the value exactly as Hyperliquid wrote it (text), its
 *              own time, when PNL read it, the raw answer and its sha256, so anyone can check it. A coin's price is
 *              the one exception: the price answer lists every Hyperliquid market (about 73 KB), and PNL keeps only
 *              that coin's own entry as text with the sha256 of that text, not of Hyperliquid's bytes. A second
 *              reading of the same observation never replaces the first.
 *   fresh      a reading counts only when Hyperliquid's own last point is at or after the time it measures and at most
 *              two minutes older than PNL's read (stage 0: it is 1 to 2 s old). Both subjects are read in one pass
 *              and stored together, or not at all.
 *   late       a reading is retried each tick for the frozen rule's grace (120 minutes) and never taken after it: the
 *              market is then void (operator.ts `void`), never resolved on a reading that came too late.
 *   decision   computed from stored evidence only, never from a fresh read, in exact decimals: the same evidence always
 *              gives the same side, and a tie pays NO.
 *
 * `perpDay` is never read (stage 0: its start is fixed per trader and its length 24.6 to 26.1 hours). A reading costs
 * 20 Hyperliquid weight per subject; the worker takes at most a few markets a tick.
 *
 * TRADER VS A COIN (`versus_asset`: the account return, adjusted for deposits, withdrawals and fees, against the
 * coin's spot return from a named price source at the same timestamps). The trader is read from the same `portfolio`
 * answer, window `allTime` (the whole account, spot and perps): its PnL and its account value, both the last points,
 * written at the same moment. A check before this market type opened found, on the 16
 * traders then on the board, that this PnL moves with the account value except for the money sent in and out: to the cent
 * on 15 over a week of history, and on the 16th to the value of one token transfer; the perps-only window does not, for
 * traders who keep their margin in spot. The coin's price is Hyperliquid's oracle price (`metaAndAssetCtxs`, `oraclePx`:
 * the validators' weighted median of the coin's spot price on the major exchanges, 6 to 15 bps from Coinbase's spot when
 * checked, the same source at both ends), read in the same pass, its time PNL's read.
 */

export const HL_INFO_URL = "https://api.hyperliquid.xyz/info";
const READ_TIMEOUT_MS = 8_000;
/** Answers measured at 22 to 30 KB (stage 0); room for a long history, and no more. */
const MAX_ANSWER_BYTES = 512 * 1024;
/** Hyperliquid's last point may be this much older than PNL's read and still count (stage 0: 1 to 2 s). */
export const MAX_SOURCE_AGE_MS = 2 * 60_000;
/** A point may claim a time after PNL's read by at most this (two clocks); more is refused as a point from the future. */
export const MAX_SOURCE_AHEAD_MS = 30_000;
/** Every subject of a market is read within this of the others: "both traders in the same minute". */
export const SAME_MINUTE_MS = 60_000;
/** The frozen grace for a late reading (contract.ts `PredictRules.lateReadingMinutes`). */
export const LATE_READING_MINUTES = 120;
const MINUTE_MS = 60_000;

export type ReadingRole = "start" | "end";

// ---------------------------------------------------------------------------------------------------------------
// exact decimals (Hyperliquid writes "669296.594952", "-1234.5", "0.0")
// ---------------------------------------------------------------------------------------------------------------

const DECIMAL = /^-?\d{1,18}(\.\d{1,12})?$/;
const SCALE = 12;

export const isDecimal = (text: string): boolean => DECIMAL.test(text);

function scaled(text: string): bigint {
  if (!isDecimal(text)) throw new RangeError(`not a decimal: ${text.slice(0, 40)}`);
  const negative = text.startsWith("-");
  const [whole, fraction = ""] = (negative ? text.slice(1) : text).split(".");
  const value = BigInt(whole! + fraction.padEnd(SCALE, "0"));
  return negative ? -value : value;
}

function textOf(value: bigint): string {
  const negative = value < 0n;
  const digits = (negative ? -value : value).toString().padStart(SCALE + 1, "0");
  const fraction = digits.slice(-SCALE).replace(/0+$/, "");
  return `${negative ? "-" : ""}${digits.slice(0, -SCALE)}${fraction === "" ? "" : `.${fraction}`}`;
}

/** `end - start`, exact. */
export const decimalChange = (start: string, end: string): string => textOf(scaled(end) - scaled(start));
/** -1, 0 or 1, exact. */
export function decimalCompare(a: string, b: string): -1 | 0 | 1 {
  const difference = scaled(a) - scaled(b);
  return difference > 0n ? 1 : difference < 0n ? -1 : 0;
}

// ---------------------------------------------------------------------------------------------------------------
// one reading
// ---------------------------------------------------------------------------------------------------------------

export type AllTimePoint = { value: string; sourceAt: Date };
export type PortfolioWindow = "perpAllTime" | "allTime";

/** The last point of one series of one window of a `portfolio` answer, from the raw text. Null for anything else. Pure. */
export function lastPointOf(rawText: string, window: PortfolioWindow, series: "pnlHistory" | "accountValueHistory"): AllTimePoint | null {
  let answer: unknown;
  try {
    answer = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!Array.isArray(answer)) return null;
  const found = answer.find((entry): entry is [string, Record<string, unknown>] => Array.isArray(entry) && entry[0] === window && entry[1] !== null && typeof entry[1] === "object");
  const history = found?.[1][series];
  if (!Array.isArray(history) || history.length === 0) return null;
  const last = history[history.length - 1] as unknown;
  if (!Array.isArray(last) || last.length < 2) return null;
  const [time, value] = last as [unknown, unknown];
  if (typeof time !== "number" || !Number.isSafeInteger(time) || time <= 0 || typeof value !== "string" || !isDecimal(value)) return null;
  return { value, sourceAt: new Date(time) };
}

/** The last point of `perpAllTime`'s `pnlHistory`, from the raw answer. Null for anything else. Pure. */
export const allTimePnlOf = (rawText: string): AllTimePoint | null => lastPointOf(rawText, "perpAllTime", "pnlHistory");

/**
 * A coin's oracle price from a raw `metaAndAssetCtxs` answer (`[meta, contexts]`, matched by position in the universe),
 * with the coin's own entry as the text PNL keeps (the whole answer is about 73 KB for 235 markets). Null for anything
 * else, or a price that is not a positive decimal. Pure.
 */
export function oraclePriceOf(rawText: string, asset: PredictAsset): { value: string; entry: string } | null {
  let answer: unknown;
  try {
    answer = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!Array.isArray(answer) || answer.length < 2) return null;
  const [meta, contexts] = answer as [unknown, unknown];
  const universe = meta !== null && typeof meta === "object" ? (meta as Record<string, unknown>).universe : undefined;
  if (!Array.isArray(universe) || !Array.isArray(contexts)) return null;
  const index = universe.findIndex((one) => one !== null && typeof one === "object" && (one as Record<string, unknown>).name === asset);
  const context = index < 0 ? undefined : (contexts[index] as unknown);
  if (context === null || typeof context !== "object") return null;
  const value = (context as Record<string, unknown>).oraclePx;
  if (typeof value !== "string" || !isDecimal(value) || value.startsWith("-") || !/[1-9]/.test(value)) return null;
  return { value, entry: JSON.stringify({ name: asset, ...(context as Record<string, unknown>) }) };
}

export type RawReading = { ok: true; rawText: string; readAt: Date } | { ok: false; reason: string };

/** One `portfolio` read: a fixed host, no redirect, a deadline, a bounded answer. */
export const readPortfolio = (address: string): Promise<RawReading> => readInfo({ type: "portfolio", user: address });

/** One `metaAndAssetCtxs` read (every perp's context, the oracle price among them), bounded the same way. */
export const readPrices = (): Promise<RawReading> => readInfo({ type: "metaAndAssetCtxs" });

/** One info read for the liquidation and price_touch readings (`clearinghouseState`, `userFillsByTime`, `candleSnapshot`):
 *  the same fixed host and deadline, a bound sized for a full page of 2,000 fills or a week of five-minute candles. */
export type InfoRead = (body: Record<string, unknown>) => Promise<RawReading>;
const MAX_HISTORY_BYTES = 2 * 1024 * 1024;
export const readHistoryInfo: InfoRead = (body) => readInfo(body, MAX_HISTORY_BYTES);

async function readInfo(body: Record<string, unknown>, maxBytes = MAX_ANSWER_BYTES): Promise<RawReading> {
  try {
    const response = await fetch(HL_INFO_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(READ_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      void response.body?.cancel().catch(() => {});
      return { ok: false, reason: `http_${response.status}` };
    }
    const read = await readBoundedResponse(response, maxBytes, { signal: AbortSignal.timeout(READ_TIMEOUT_MS) });
    if (read.truncated) return { ok: false, reason: "too_large" };
    return { ok: true, rawText: read.text, readAt: new Date() };
  } catch (error) {
    return { ok: false, reason: describeFailure(error).slice(0, 120) };
  }
}

/** The subjects' keys, traders and coins, in their frozen order (A first). */
export function subjectKeysOf(subjects: unknown): MarketSubjectKey[] {
  if (!Array.isArray(subjects)) return [];
  return subjects.flatMap((subject) => {
    const key = subject !== null && typeof subject === "object" ? (subject as Record<string, unknown>).key : undefined;
    return typeof key === "string" && isMarketSubjectKey(key) ? [key] : [];
  });
}

/** The `portfolio` window a market's frozen rules read: `allTime` for versus_asset, `perpAllTime` otherwise. */
export const windowOf = (rules: unknown): PortfolioWindow =>
  rules !== null && typeof rules === "object" && (rules as Record<string, unknown>).window === "allTime" ? "allTime" : "perpAllTime";

/** The observation a trader's account value is stored under, beside its PnL's (versus_asset). */
export const equityObservationOf = (observation: string): string => `${observation}:equity`;

/** The frozen rule's grace for a late reading, in minutes (120 unless the market's rules say otherwise). */
export function lateReadingMinutesOf(rules: unknown): number {
  const value = rules !== null && typeof rules === "object" && !Array.isArray(rules) ? (rules as Record<string, unknown>).lateReadingMinutes : undefined;
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 24 * 60 ? value : LATE_READING_MINUTES;
}

export const readingTimeOf = (row: Pick<PredictMarket, "measureFrom" | "observesAt">, role: ReadingRole): Date => (role === "start" ? row.measureFrom : row.observesAt);

/**
 * The last moment a reading may still be taken; past it the market is void by its frozen rule. The end reading: two
 * hours (the rule's grace) after its time. The start reading: the same grace, but never at or past the end reading's
 * time, so a late start can shorten the measured window and never empty it (otherwise a 15-minute round whose start
 * came 30 minutes late would measure one minute).
 */
export function readingDeadlineOf(row: Pick<PredictMarket, "measureFrom" | "observesAt" | "rules">, role: ReadingRole): Date {
  const late = lateReadingMinutesOf(row.rules) * MINUTE_MS;
  if (role === "end") return new Date(row.observesAt.getTime() + late);
  return new Date(Math.min(row.measureFrom.getTime() + late, row.observesAt.getTime() - MINUTE_MS));
}

/**
 * Whether every subject's reading for this role is stored. In a trader vs coin market a trader's reading is complete only
 * with its account value beside it, from the same answer (the same sha256, where the rows carry it): the decision needs
 * both, so a PnL row alone (an older build's, or a row the account value was never stored with) is no reading at all and
 * the market can still go void by its rule.
 */
export function readingComplete(keys: readonly MarketSubjectKey[], evidence: readonly (Pick<PredictEvidence, "subject" | "observation"> & Partial<Pick<PredictEvidence, "sha256">>)[], role: ReadingRole): boolean {
  const versus = keys.some((key) => isAssetKey(key));
  return (
    keys.length > 0 &&
    keys.every((key) => {
      const reading = evidence.find((row) => row.subject === key && row.observation === role);
      if (reading === undefined) return false;
      if (!versus || isAssetKey(key)) return true;
      const equity = evidence.find((row) => row.subject === key && row.observation === equityObservationOf(role));
      return equity !== undefined && (reading.sha256 === undefined || equity.sha256 === undefined || reading.sha256 === equity.sha256);
    })
  );
}
/** The observations `readingComplete` reads for a role, the account values included. */
export const completeObservationsOf = (role: ReadingRole): string[] => [...new Set(["start", role, equityObservationOf("start"), equityObservationOf(role)])];

/** One evidence row to store. `rawText` null: the row shares the answer of the row beside it (its sha256 says which). */
type ReadRow = { subject: MarketSubjectKey; observation: string; role: string; value: string; sourceAt: Date; readAt: Date; rawText: string | null; sha256: string };
type ReadPass = { ok: true; rows: ReadRow[] } | { ok: false; reason: string; detail?: Record<string, unknown> };
const sha256Of = (text: string): string => createHash("sha256").update(text).digest("hex");

/**
 * EVERY SUBJECT OF A MARKET IN ONE PASS (the start, end and interim readings all go through here): each trader's
 * `portfolio` and, when the market measures a coin, one `metaAndAssetCtxs`, asked at once; each point checked (at or
 * after `target` when there is one, fresh at PNL's read, not from the future), every point within the same minute. The
 * rows to store under `observation`, or why not. A trader under `allTime` rules (versus_asset) gives two rows from its one
 * answer: its PnL, and its account value under `<observation>:equity`, both points written at the same moment or the
 * reading is refused. A coin gives its oracle price, its time PNL's read, its raw text the coin's own entry.
 */
async function readSubjects(keys: readonly MarketSubjectKey[], rules: unknown, observation: string, role: string, target: Date | null, read: (address: string) => Promise<RawReading>, prices: () => Promise<RawReading>): Promise<ReadPass> {
  const window = windowOf(rules);
  const priced = keys.some(isAssetKey) ? prices() : null;
  // Every subject read at once: the same second, and one node wait per market rather than one per subject.
  const raws = await Promise.all(keys.map((key) => (isAssetKey(key) ? priced! : read(key.slice("hl:".length)))));
  const rows: ReadRow[] = [];
  const times: number[] = [];
  for (const [index, key] of keys.entries()) {
    const raw = raws[index]!;
    if (!raw.ok) return { ok: false, reason: "not_read", detail: { subject: key, detail: raw.reason } };
    if (isAssetKey(key)) {
      const price = oraclePriceOf(raw.rawText, key.slice("px:".length) as PredictAsset);
      if (price === null) return { ok: false, reason: "no_price", detail: { subject: key } };
      rows.push({ subject: key, observation, role, value: price.value, sourceAt: raw.readAt, readAt: raw.readAt, rawText: price.entry, sha256: sha256Of(price.entry) });
      times.push(raw.readAt.getTime());
      continue;
    }
    const point = lastPointOf(raw.rawText, window, "pnlHistory");
    if (point === null) return { ok: false, reason: "no_all_time_point", detail: { subject: key } };
    // Hyperliquid's own point must measure the target time (at or after it) and be fresh at PNL's read, and no point
    // may claim a time after the read itself (a clock that ran ahead would pass any freshness check).
    if (target !== null && point.sourceAt.getTime() < target.getTime()) return { ok: false, reason: "point_before_target", detail: { subject: key, sourceAt: point.sourceAt.toISOString() } };
    if (raw.readAt.getTime() - point.sourceAt.getTime() > MAX_SOURCE_AGE_MS) return { ok: false, reason: "point_stale", detail: { subject: key, sourceAt: point.sourceAt.toISOString() } };
    if (point.sourceAt.getTime() - raw.readAt.getTime() > MAX_SOURCE_AHEAD_MS) return { ok: false, reason: "point_in_future", detail: { subject: key, sourceAt: point.sourceAt.toISOString() } };
    const sha256 = sha256Of(raw.rawText);
    rows.push({ subject: key, observation, role, value: point.value, sourceAt: point.sourceAt, readAt: raw.readAt, rawText: raw.rawText, sha256 });
    if (window === "allTime") {
      const equity = lastPointOf(raw.rawText, "allTime", "accountValueHistory");
      if (equity === null || equity.sourceAt.getTime() !== point.sourceAt.getTime()) return { ok: false, reason: "no_account_value", detail: { subject: key } };
      rows.push({ subject: key, observation: equityObservationOf(observation), role: "equity", value: equity.value, sourceAt: equity.sourceAt, readAt: raw.readAt, rawText: null, sha256 });
    }
    times.push(point.sourceAt.getTime());
  }
  if (Math.max(...times) - Math.min(...times) > SAME_MINUTE_MS) return { ok: false, reason: "not_same_minute" };
  return { ok: true, rows };
}

// ---------------------------------------------------------------------------------------------------------------
// liquidation and price_touch readings (will a trader be liquidated, will a coin touch a price)
// ---------------------------------------------------------------------------------------------------------------

const recordOf = (value: unknown): Record<string, unknown> | null => (value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

/** A Hyperliquid coin's name as the info door writes it on the main dex ("BTC", "kPEPE"). */
export const HL_COIN = /^[A-Za-z0-9]{1,16}$/;
/** A liquidated long is sold back to the book ("A"), a liquidated short bought back ("B"). */
const CLOSING_SIDE: Record<"long" | "short", "A" | "B"> = { long: "A", short: "B" };
/** Hyperliquid answers at most 2,000 fills a call; a longer window is read page by page, at most this many pages. */
export const FILLS_PER_PAGE = 2_000;
const MAX_FILL_PAGES = 10;
/** The end reading of a liquidation or price_touch market is taken no sooner than this after the window ends: the last
 *  fill and the last candle are final when read. */
export const HISTORY_SETTLE_MS = 60_000;
export const CANDLE_MS = 5 * MINUTE_MS;

/** A liquidation market's frozen terms, or null for anything else. */
export function liquidationTermsOf(rules: unknown): { coin: string; side: "long" | "short" } | null {
  const frozen = recordOf(rules);
  return frozen !== null && typeof frozen.coin === "string" && HL_COIN.test(frozen.coin) && (frozen.side === "long" || frozen.side === "short") ? { coin: frozen.coin, side: frozen.side } : null;
}

/** A price_touch market's frozen terms, or null for anything else (a level that is not a positive decimal included). */
export function touchTermsOf(rules: unknown): { asset: PredictAsset; level: string; direction: "up" | "down" } | null {
  const frozen = recordOf(rules);
  if (frozen === null || (frozen.asset !== "BTC" && frozen.asset !== "SOL") || (frozen.direction !== "up" && frozen.direction !== "down")) return null;
  const level = frozen.level;
  return typeof level === "string" && isDecimal(level) && !level.startsWith("-") && /[1-9]/.test(level) ? { asset: frozen.asset, level, direction: frozen.direction } : null;
}

/**
 * A position's signed size on one coin (long positive) from a raw `clearinghouseState`, with the answer's own time; "0"
 * when the account holds none of that coin. Null for anything else. Pure.
 */
export function positionOf(rawText: string, coin: string): { size: string; sourceAt: Date } | null {
  let answer: unknown;
  try {
    answer = JSON.parse(rawText);
  } catch {
    return null;
  }
  const state = recordOf(answer);
  if (state === null || !Array.isArray(state.assetPositions)) return null;
  const time = state.time;
  if (typeof time !== "number" || !Number.isSafeInteger(time) || time <= 0) return null;
  let size = "0";
  for (const entry of state.assetPositions) {
    const position = recordOf(recordOf(entry)?.position);
    if (position === null) return null;
    if (position.coin !== coin) continue;
    if (typeof position.szi !== "string" || !isDecimal(position.szi)) return null;
    size = position.szi;
  }
  return { size, sourceAt: new Date(time) };
}

/**
 * The fills of raw `userFillsByTime` pages that liquidated `user` (lowercase): `liquidation.liquidatedUser` IS the user (a
 * maker who took the other side carries the same object naming the OTHER wallet, src/lib/perps/liquidation-fold.ts), at a
 * time within [from, to], each fill once by its trade id; with how many fills of the window were read. Null when a page is
 * not a list of fills. Pure.
 */
export function liquidationFillsOf(pages: readonly string[], user: string, from: number, to: number): { scanned: number; fills: Record<string, unknown>[] } | null {
  const seen = new Set<string>();
  const fills: Record<string, unknown>[] = [];
  let scanned = 0;
  for (const page of pages) {
    let rows: unknown;
    try {
      rows = JSON.parse(page);
    } catch {
      return null;
    }
    if (!Array.isArray(rows)) return null;
    for (const raw of rows) {
      const fill = recordOf(raw);
      if (fill === null || typeof fill.time !== "number" || !Number.isSafeInteger(fill.time) || (typeof fill.tid !== "number" && typeof fill.tid !== "string")) return null;
      const id = `${String(fill.tid)}:${String(fill.coin)}:${fill.time}`;
      if (seen.has(id)) continue;
      seen.add(id);
      if (fill.time < from || fill.time > to) continue;
      scanned += 1;
      const liquidation = recordOf(fill.liquidation);
      if (typeof liquidation?.liquidatedUser === "string" && liquidation.liquidatedUser.toLowerCase() === user) fills.push(fill);
    }
  }
  return { scanned, fills };
}

/** How many liquidation ORDERS hit the `side` position on `coin`: one order filled against many makers is one (its `oid`,
 *  as the Rekt store counts events). Null for a fill without an order id. Pure. */
export function liquidationOrdersOf(fills: readonly unknown[], coin: string, side: "long" | "short"): number | null {
  const orders = new Set<string>();
  for (const raw of fills) {
    const fill = recordOf(raw);
    if (fill === null) return null;
    if (fill.coin !== coin || fill.side !== CLOSING_SIDE[side]) continue;
    if (typeof fill.oid !== "number" && typeof fill.oid !== "string") return null;
    orders.add(String(fill.oid));
  }
  return orders.size;
}

/** The text a liquidation market keeps as its end reading: the user, the window, each page's sha256, how many fills of
 *  the window were read, and every fill that liquidated the user (any coin). */
export const liquidationTextOf = (user: string, from: number, to: number, pages: readonly string[], found: { scanned: number; fills: readonly unknown[] }): string =>
  JSON.stringify({ user, from, to, pages: pages.map(sha256Of), scanned: found.scanned, liquidations: found.fills });

/** The count a stored liquidation reading gives, recomputed from its stored text (the user, the window and the fills it
 *  names); null for a text that is not one, or one about another user. Pure. */
export function liquidationCountOf(text: string, user: string, terms: { coin: string; side: "long" | "short" }): number | null {
  let stored: unknown;
  try {
    stored = JSON.parse(text);
  } catch {
    return null;
  }
  const kept = recordOf(stored);
  if (kept === null || kept.user !== user || typeof kept.from !== "number" || typeof kept.to !== "number" || !Array.isArray(kept.liquidations)) return null;
  const again = liquidationFillsOf([JSON.stringify(kept.liquidations)], user, kept.from, kept.to);
  if (again === null || again.fills.length !== kept.liquidations.length) return null;
  return liquidationOrdersOf(again.fills, terms.coin, terms.side);
}

/**
 * The window's extreme from a raw `candleSnapshot` answer: every five-minute bar of [from, to) exactly once, each one
 * Hyperliquid's for `asset` at `5m` with its low at or under its high, and the highest high (up) or the lowest low
 * (down) among them. Bars outside the window are ignored. Null when the window is not whole bars or a bar is missing,
 * doubled or malformed. Pure.
 */
export function candleExtremeOf(rawText: string, asset: PredictAsset, from: number, to: number, direction: "up" | "down"): { extreme: string; bars: number } | null {
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from % CANDLE_MS !== 0 || to % CANDLE_MS !== 0 || to <= from) return null;
  let answer: unknown;
  try {
    answer = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!Array.isArray(answer)) return null;
  const positive = (value: unknown): value is string => typeof value === "string" && isDecimal(value) && !value.startsWith("-") && /[1-9]/.test(value);
  const seen = new Set<number>();
  let extreme: string | null = null;
  for (const raw of answer) {
    const bar = recordOf(raw);
    if (bar === null || typeof bar.t !== "number" || !Number.isSafeInteger(bar.t)) return null;
    if (bar.t < from || bar.t >= to) continue;
    if (bar.s !== asset || bar.i !== "5m" || bar.T !== bar.t + CANDLE_MS - 1 || (bar.t - from) % CANDLE_MS !== 0 || seen.has(bar.t)) return null;
    if (!positive(bar.h) || !positive(bar.l) || decimalCompare(bar.l, bar.h) > 0) return null;
    seen.add(bar.t);
    const candidate = direction === "up" ? bar.h : bar.l;
    if (extreme === null || decimalCompare(candidate, extreme) === (direction === "up" ? 1 : -1)) extreme = candidate;
  }
  const bars = (to - from) / CANDLE_MS;
  return seen.size === bars && extreme !== null ? { extreme, bars } : null;
}

/**
 * A liquidation market's reading of its one trader. The start (and every interim) reading: the account's
 * `clearinghouseState`, the position's signed size on the rules' coin, checked fresh like a PnL point. The end reading, a
 * minute or more after the window ends: every fill of the window (`userFillsByTime`, page by page), kept as the fills that
 * liquidated the trader with each page's sha256; its value the number of liquidation orders on the rules' coin and side.
 */
async function readLiquidation(key: MarketSubjectKey, rules: unknown, observation: string, role: string, target: Date | null, window: { from: Date; to: Date }, info: InfoRead): Promise<ReadPass> {
  const terms = liquidationTermsOf(rules);
  if (terms === null || !isSubjectKey(key)) return { ok: false, reason: "no_terms" };
  const user = key.slice("hl:".length);
  if (role !== "end") {
    const raw = await info({ type: "clearinghouseState", user });
    if (!raw.ok) return { ok: false, reason: "not_read", detail: { subject: key, detail: raw.reason } };
    const position = positionOf(raw.rawText, terms.coin);
    if (position === null) return { ok: false, reason: "no_account_state", detail: { subject: key } };
    if (target !== null && position.sourceAt.getTime() < target.getTime()) return { ok: false, reason: "point_before_target", detail: { subject: key, sourceAt: position.sourceAt.toISOString() } };
    if (raw.readAt.getTime() - position.sourceAt.getTime() > MAX_SOURCE_AGE_MS) return { ok: false, reason: "point_stale", detail: { subject: key, sourceAt: position.sourceAt.toISOString() } };
    if (position.sourceAt.getTime() - raw.readAt.getTime() > MAX_SOURCE_AHEAD_MS) return { ok: false, reason: "point_in_future", detail: { subject: key, sourceAt: position.sourceAt.toISOString() } };
    return { ok: true, rows: [{ subject: key, observation, role, value: position.size, sourceAt: position.sourceAt, readAt: raw.readAt, rawText: raw.rawText, sha256: sha256Of(raw.rawText) }] };
  }
  const from = window.from.getTime();
  const to = window.to.getTime();
  const pages: string[] = [];
  let start = from;
  let readAt: Date | null = null;
  for (let page = 0; ; page += 1) {
    if (page >= MAX_FILL_PAGES) return { ok: false, reason: "too_many_fills", detail: { subject: key } };
    const raw = await info({ type: "userFillsByTime", user, startTime: start, endTime: to, aggregateByTime: false });
    if (!raw.ok) return { ok: false, reason: "not_read", detail: { subject: key, detail: raw.reason } };
    if (readAt === null) {
      readAt = raw.readAt;
      if (readAt.getTime() < to + HISTORY_SETTLE_MS) return { ok: false, reason: "too_soon", detail: { subject: key } };
    }
    let rows: unknown;
    try {
      rows = JSON.parse(raw.rawText);
    } catch {
      rows = null;
    }
    if (!Array.isArray(rows)) return { ok: false, reason: "not_fills", detail: { subject: key } };
    pages.push(raw.rawText);
    if (rows.length < FILLS_PER_PAGE) break;
    // A full page: the next one starts at its newest fill's millisecond (a fill read twice counts once, by its trade id).
    const newest = Math.max(...rows.map((row) => Number(recordOf(row)?.time)));
    if (!Number.isSafeInteger(newest) || newest <= start) return { ok: false, reason: "fills_page_stuck", detail: { subject: key } };
    if (newest >= to) break;
    start = newest;
  }
  const found = liquidationFillsOf(pages, user, from, to);
  const count = found === null ? null : liquidationOrdersOf(found.fills, terms.coin, terms.side);
  if (found === null || count === null) return { ok: false, reason: "not_fills", detail: { subject: key } };
  const text = liquidationTextOf(user, from, to, pages, found);
  return { ok: true, rows: [{ subject: key, observation, role, value: String(count), sourceAt: window.to, readAt: readAt!, rawText: text, sha256: sha256Of(text) }] };
}

/** A price_touch market's end reading, a minute or more after the window ends: Hyperliquid's five-minute candles of the
 *  window, kept as Hyperliquid wrote them, its value the window's extreme in the rules' direction. */
async function readTouch(key: MarketSubjectKey, rules: unknown, observation: string, role: string, window: { from: Date; to: Date }, info: InfoRead): Promise<ReadPass> {
  const terms = touchTermsOf(rules);
  if (terms === null || key !== `px:${terms.asset}`) return { ok: false, reason: "no_terms" };
  const from = window.from.getTime();
  const to = window.to.getTime();
  const raw = await info({ type: "candleSnapshot", req: { coin: terms.asset, interval: "5m", startTime: from, endTime: to - 1 } });
  if (!raw.ok) return { ok: false, reason: "not_read", detail: { subject: key, detail: raw.reason } };
  if (raw.readAt.getTime() < to + HISTORY_SETTLE_MS) return { ok: false, reason: "too_soon", detail: { subject: key } };
  const found = candleExtremeOf(raw.rawText, terms.asset, from, to, terms.direction);
  if (found === null) return { ok: false, reason: "candles_incomplete", detail: { subject: key } };
  return { ok: true, rows: [{ subject: key, observation, role, value: found.extreme, sourceAt: window.to, readAt: raw.readAt, rawText: raw.rawText, sha256: sha256Of(raw.rawText) }] };
}

export type Readers = { read: (address: string) => Promise<RawReading>; prices: () => Promise<RawReading>; info: InfoRead };

/** One reading of a market, by its frozen rules: a liquidation market's account or fills, a price_touch market's candles at
 *  its end (its start and interim readings are the oracle price, as a coin's), every other market's subjects in one pass. */
function readPass(row: Pick<PredictMarket, "rules" | "measureFrom" | "observesAt">, keys: readonly MarketSubjectKey[], observation: string, role: string, target: Date | null, readers: Readers): Promise<ReadPass> {
  const comparator = recordOf(row.rules)?.comparator;
  const window = { from: row.measureFrom, to: row.observesAt };
  if (comparator === "liquidated") return keys.length === 1 ? readLiquidation(keys[0]!, row.rules, observation, role, target, window, readers.info) : Promise.resolve({ ok: false, reason: "no_terms" });
  if (comparator === "touches" && role === "end") return keys.length === 1 ? readTouch(keys[0]!, row.rules, observation, role, window, readers.info) : Promise.resolve({ ok: false, reason: "no_terms" });
  return readSubjects(keys, row.rules, observation, role, target, readers.read, readers.prices);
}

// ---------------------------------------------------------------------------------------------------------------
// a field's options: one reading for the whole group
// ---------------------------------------------------------------------------------------------------------------

type MemberRow = Pick<PredictMarket, "id" | "template" | "status" | "rules" | "subjects" | "measureFrom" | "observesAt">;
const MEMBER_SELECT = { id: true, template: true, status: true, rules: true, subjects: true, measureFrom: true, observesAt: true } as const;
/** A group member past its picks: the statuses a reading is taken in or shared to. */
const MEASURED = ["closed", "observing", "awaiting_verification"];

/**
 * The options of this market's group that are past their picks and share its subjects (in the same order) and its two
 * reading times, this market first; just this market when it names no group. Only these share its readings: an option
 * drafted with another field or other times never receives them (and the settle refuses the group, operator.ts).
 */
export async function groupMembersOf(row: MemberRow): Promise<MemberRow[]> {
  const group = groupOf(row.rules);
  if (group === null) return [row];
  const keys = subjectKeysOf(row.subjects).join(",");
  const rows = await db().predictMarket.findMany({
    where: { template: row.template, measureFrom: row.measureFrom, observesAt: row.observesAt, status: { in: MEASURED }, id: { not: row.id } },
    orderBy: [{ id: "asc" }],
    select: MEMBER_SELECT,
  });
  return [row, ...rows.filter((one) => groupOf(one.rules)?.key === group.key && subjectKeysOf(one.subjects).join(",") === keys)];
}

/**
 * A grouped market's `role` reading: ONE reading for every option. An option that already holds it complete gives it to
 * the others, row for row (the same values, times, raw answers and sha256s); else the group is read once and every option
 * stores the same rows in one statement. Each option then moves on as a lone market does.
 */
async function takeGroupReadings(row: PredictMarket, keys: readonly MarketSubjectKey[], role: ReadingRole, target: Date, readers: Readers, say: (reason: string, detail?: Record<string, unknown>) => TakeAnswer): Promise<TakeAnswer> {
  const members = await groupMembersOf(row);
  const ids = members.map((member) => member.id);
  const stored = await db().predictEvidence.findMany({ where: { marketId: { in: ids }, observation: { in: completeObservationsOf(role) } }, select: { marketId: true, subject: true, observation: true, sha256: true } });
  const of = (id: string) => stored.filter((one) => one.marketId === id);
  const own = readingComplete(keys, of(row.id), role);
  const donor = own ? row : members.find((member) => readingComplete(keys, of(member.id), role));
  if (donor === undefined) {
    if (role === "end" && !readingComplete(keys, of(row.id), "start")) return say("start_missing");
    const pass = await readPass(row, keys, role, role, target, readers);
    if (!pass.ok) return say(pass.reason, pass.detail);
    await db().predictEvidence.createMany({
      data: ids.flatMap((marketId) => pass.rows.map((reading) => ({ marketId, subject: reading.subject, observation: reading.observation, role: reading.role, sourceAt: reading.sourceAt, readAt: reading.readAt, value: reading.value, sha256: reading.sha256, rawText: reading.rawText }))),
      skipDuplicates: true,
    });
    log("info", "predict.result", { event: "reading_stored", market: row.id, role, subjects: keys.length, group: ids.length });
  } else {
    const missing = members.filter((member) => !readingComplete(keys, of(member.id), role)).map((member) => member.id);
    if (missing.length > 0) {
      const rows = await db().predictEvidence.findMany({ where: { marketId: donor.id, observation: { in: [role, equityObservationOf(role)] } } });
      await db().predictEvidence.createMany({
        data: missing.flatMap((marketId) => rows.map((one) => ({ marketId, subject: one.subject, observation: one.observation, role: one.role, sourceAt: one.sourceAt, readAt: one.readAt, value: one.value, sha256: one.sha256, rawText: one.rawText }))),
        skipDuplicates: true,
      });
      log("info", "predict.result", { event: "reading_shared", market: donor.id, role, to: missing.length });
    }
  }
  for (const id of ids) await moveOn(id, role);
  return own ? "already" : "stored";
}

export type TakeAnswer = "stored" | "already" | "not_due" | "late" | "incomplete";

/**
 * The `role` reading of every subject of one market: read in one pass, checked, stored together, insert-once. A
 * stored start moves `closed` to `observing`; a stored end moves `observing` to `awaiting_verification`.
 */
export async function takeReadings(
  marketId: string,
  role: ReadingRole,
  now: Date,
  read: (address: string) => Promise<RawReading> = readPortfolio,
  prices: () => Promise<RawReading> = readPrices,
  info: InfoRead = readHistoryInfo,
): Promise<TakeAnswer> {
  const row = await db().predictMarket.findUnique({ where: { id: marketId } });
  if (row === null) return "incomplete";
  const target = readingTimeOf(row, role);
  if (now.getTime() < target.getTime()) return "not_due";
  if (now.getTime() > readingDeadlineOf(row, role).getTime()) return "late";
  const keys = subjectKeysOf(row.subjects);
  const say = (reason: string, detail: Record<string, unknown> = {}): TakeAnswer => {
    log("warn", "predict.result", { event: "reading_incomplete", market: row.id, role, reason, ...detail });
    return "incomplete";
  };
  if (keys.length === 0) return say("no_subjects");
  if (groupOf(row.rules) !== null) return takeGroupReadings(row, keys, role, target, { read, prices, info }, say);
  const stored = await db().predictEvidence.findMany({ where: { marketId: row.id, observation: { in: completeObservationsOf(role) } }, select: { subject: true, observation: true, sha256: true } });
  if (readingComplete(keys, stored, role)) {
    await moveOn(row.id, role);
    return "already";
  }
  // The end reading is worth nothing without the start: the change needs both.
  if (role === "end" && !readingComplete(keys, stored, "start")) return say("start_missing");

  const pass = await readPass(row, keys, role, role, target, { read, prices, info });
  if (!pass.ok) return say(pass.reason, pass.detail);

  // One statement: every subject's reading or none. A reading already stored is kept, never replaced.
  await db().predictEvidence.createMany({
    data: pass.rows.map((reading) => ({ marketId: row.id, subject: reading.subject, observation: reading.observation, role: reading.role, sourceAt: reading.sourceAt, readAt: reading.readAt, value: reading.value, sha256: reading.sha256, rawText: reading.rawText })),
    skipDuplicates: true,
  });
  log("info", "predict.result", { event: "reading_stored", market: row.id, role, subjects: keys.length });
  await moveOn(row.id, role);
  return "stored";
}

async function moveOn(marketId: string, role: ReadingRole): Promise<void> {
  if (role === "start") await db().predictMarket.updateMany({ where: { id: marketId, status: "closed" }, data: { status: "observing" } });
  else await db().predictMarket.updateMany({ where: { id: marketId, status: { in: ["closed", "observing"] } }, data: { status: "awaiting_verification" } });
}

/** When this process last asked for each market's reading: the due list turns, so a market that keeps failing its read
 *  cannot hold every other market's reading back. One leader runs the pass; a new one starts
 *  the turn over, which only reorders. */
const lastAsked = new Map<string, number>();
const DUE_WINDOW = 50;

/**
 * The worker's pass: the markets whose reading is due and not yet late, at most `take` a tick: the ones asked least
 * recently first (never asked first of all), then the longest due. A market whose reading went late stays where it is
 * for the operator's `void`.
 */
export async function takeDueReadings(now: Date, deadline = Number.POSITIVE_INFINITY, take = 4, read?: (address: string) => Promise<RawReading>, prices?: () => Promise<RawReading>, info?: InfoRead): Promise<number> {
  const lateFrom = new Date(now.getTime() - LATE_READING_MINUTES * MINUTE_MS);
  const candidates = await db().predictMarket.findMany({
    where: {
      OR: [
        { status: "closed", measureFrom: { lte: now, gte: lateFrom } },
        { status: "observing", observesAt: { lte: now, gte: lateFrom } },
      ],
    },
    orderBy: [{ closesAt: "asc" }, { id: "asc" }],
    take: DUE_WINDOW,
    select: { id: true, status: true },
  });
  const present = new Set(candidates.map((market) => market.id));
  for (const id of lastAsked.keys()) if (!present.has(id)) lastAsked.delete(id);
  const due = candidates
    .map((market, order) => ({ market, order, asked: lastAsked.get(market.id) ?? -1 }))
    .sort((a, b) => a.asked - b.asked || a.order - b.order)
    .slice(0, take)
    .map((entry) => entry.market);
  let stored = 0;
  for (const market of due) {
    lastAsked.set(market.id, Date.now());
    if (Date.now() > deadline) break;
    try {
      const answer = await takeReadings(market.id, market.status === "closed" ? "start" : "end", now, read, prices, info);
      if (answer === "stored") stored += 1;
    } catch (error) {
      log("error", "predict.result", { event: "reading_failed", market: market.id, detail: describeFailure(error) });
    }
  }
  return stored;
}

// ---------------------------------------------------------------------------------------------------------------
// interim readings: what a visitor watches during the contest
// ---------------------------------------------------------------------------------------------------------------

/**
 * How often an observing market is read between its start and its end: a 15-minute round every 2 minutes (so the
 * contest moves on screen while it runs), a 24-hour market every 15 minutes. Without them the contest screen shows only
 * the frozen pick price and a countdown.
 */
export const interimEveryMs = (round: boolean): number => (round ? 2 : 15) * MINUTE_MS;
/** No interim reading this close to the end reading: the end is the next figure. */
const INTERIM_END_GAP_MS = MINUTE_MS;
const INTERIM_TAKE = 2;

/** The observation an interim reading is stored under: one per market, subject and minute (evidence is insert-once). */
export const interimObservationOf = (at: Date): string => `interim:${new Date(Math.floor(at.getTime() / MINUTE_MS) * MINUTE_MS).toISOString()}`;

/**
 * PROVISIONAL readings of every observing market whose last reading is older than its interval: read and checked the
 * way the start and end readings are (both subjects at once, fresh, the same minute), stored with role `interim` under
 * their own observation. They are for watching only: no decision, settle or void reads anything but `start` and
 * `end` (decisionOf, operator.ts), and the screens label them "so far, not final".
 */
export async function takeInterimReadings(
  now: Date,
  deadline = Number.POSITIVE_INFINITY,
  read: (address: string) => Promise<RawReading> = readPortfolio,
  prices: () => Promise<RawReading> = readPrices,
  info: InfoRead = readHistoryInfo,
): Promise<number> {
  const markets = await db().predictMarket.findMany({
    where: { status: "observing", measureFrom: { lte: now }, observesAt: { gt: new Date(now.getTime() + INTERIM_END_GAP_MS) } },
    orderBy: [{ observesAt: "asc" }, { id: "asc" }],
    take: DUE_WINDOW,
    select: { ...MEMBER_SELECT, round: true },
  });
  let stored = 0;
  let taken = 0;
  // A field's options are read once for the whole group: an option a group read already covered is not read again.
  const covered = new Set<string>();
  for (const market of markets) {
    if (taken >= INTERIM_TAKE || Date.now() > deadline) break;
    if (covered.has(market.id)) continue;
    const last = await db().predictEvidence.findFirst({ where: { marketId: market.id }, orderBy: { readAt: "desc" }, select: { readAt: true } });
    if (last === null || now.getTime() - last.readAt.getTime() < interimEveryMs(market.round)) continue;
    const keys = subjectKeysOf(market.subjects);
    if (keys.length === 0) continue;
    taken += 1;
    const members = (await groupMembersOf(market)).filter((member) => member.status === "observing");
    for (const member of members) covered.add(member.id);
    const pass = await readPass(market, keys, interimObservationOf(now), "interim", null, { read, prices, info });
    if (!pass.ok) continue;
    // A group's interim rows keep only the value and its sha256 (five options would keep five copies of each answer);
    // they are for watching, never for a decision.
    const shared = members.length > 1;
    const made = await db().predictEvidence.createMany({
      data: members.flatMap((member) =>
        pass.rows.map((reading) => ({ marketId: member.id, subject: reading.subject, observation: reading.observation, role: reading.role, sourceAt: reading.sourceAt, readAt: reading.readAt, value: reading.value, sha256: reading.sha256, rawText: shared ? null : reading.rawText })),
      ),
      skipDuplicates: true,
    });
    if (made.count > 0) stored += 1;
  }
  return stored;
}

// ---------------------------------------------------------------------------------------------------------------
// the decision
// ---------------------------------------------------------------------------------------------------------------

export type DecisionValue = { subject: MarketSubjectKey; start: string; end: string; change: string; return?: string };
export type Decision = { side: PredictSide; values: DecisionValue[] };
type EvidenceRow = Pick<PredictEvidence, "subject" | "observation" | "value" | "sourceAt"> & Partial<Pick<PredictEvidence, "sha256" | "rawText">>;

/** `numerator / denominator` (both at the same scale) as a decimal fraction, rounded toward zero to `places`. Showing
 *  only: a side is never decided from it. */
export function fractionText(numerator: bigint, denominator: bigint, places = 8): string {
  if (denominator === 0n) throw new RangeError("division by zero");
  const scale = 10n ** BigInt(places);
  const q = (numerator * scale) / denominator;
  const negative = q < 0n;
  const digits = (negative ? -q : q).toString().padStart(places + 1, "0");
  const fraction = digits.slice(-places).replace(/0+$/, "");
  return `${negative ? "-" : ""}${digits.slice(0, -places)}${fraction === "" ? "" : `.${fraction}`}`;
}

/**
 * The side the stored evidence gives, under the frozen rules. Null while any subject's start or end is missing, or
 * for rules this version does not know. Pure: the same evidence always gives the same side; a tie pays NO.
 */
export function decisionOf(rules: unknown, keys: readonly MarketSubjectKey[], evidence: readonly EvidenceRow[]): Decision | null {
  if (rules === null || typeof rules !== "object" || Array.isArray(rules)) return null;
  const frozen = rules as Record<string, unknown>;
  if (frozen.version === 1 && frozen.tie === "no" && frozen.source === "hyperliquid.fills" && frozen.comparator === "liquidated") return liquidationDecision(frozen, keys, evidence);
  if (frozen.version === 1 && frozen.tie === "no" && frozen.source === "hyperliquid.candles" && frozen.comparator === "touches") return touchDecision(frozen, keys, evidence);
  if (frozen.version !== 1 || frozen.source !== "hyperliquid.portfolio" || frozen.tie !== "no") return null;
  if (frozen.comparator === "return_gt_asset") return versusAssetDecision(frozen, keys, evidence);
  if (frozen.window !== "perpAllTime" || frozen.measure !== "change" || !keys.every((key) => isSubjectKey(key))) return null;
  const values: DecisionValue[] = [];
  for (const key of keys) {
    const start = evidence.find((row) => row.subject === key && row.observation === "start");
    const end = evidence.find((row) => row.subject === key && row.observation === "end");
    if (start === undefined || end === undefined || !isDecimal(start.value) || !isDecimal(end.value)) return null;
    // A change needs an end measured after its start; anything else is no measurement at all.
    if (end.sourceAt.getTime() <= start.sourceAt.getTime()) return null;
    values.push({ subject: key, start: start.value, end: end.value, change: decimalChange(start.value, end.value) });
  }
  if (frozen.comparator === "a_gt_b") {
    if (values.length !== 2) return null;
    return { side: decimalCompare(values[0]!.change, values[1]!.change) > 0 ? "yes" : "no", values };
  }
  if (frozen.comparator === "gt_threshold") {
    const threshold = frozen.threshold;
    if (values.length !== 1 || typeof threshold !== "string" || !isDecimal(threshold)) return null;
    return { side: decimalCompare(values[0]!.change, threshold) > 0 ? "yes" : "no", values };
  }
  if (frozen.comparator === "pick_gt_field") {
    // One option of a field: YES only when the pick's change is greater than EVERY other trader's. Two at the top is no
    // winner, so every option of the field pays NO; with one shared reading at most one option is ever YES.
    const pick = values.find((value) => value.subject === frozen.pick);
    if (pick === undefined || values.length < 2 || values.length > FIELD_MAX || new Set(keys).size !== keys.length) return null;
    return { side: values.every((value) => value === pick || decimalCompare(pick.change, value.change) > 0) ? "yes" : "no", values };
  }
  return null;
}

/** The most traders a field holds. */
export const FIELD_MAX = 5;

/**
 * LIQUIDATION, decided from the two stored readings: the position's size at the start, and at the end the number of
 * liquidation orders that hit the rules' coin and side in the window, recomputed from the stored fills (a value its own
 * text does not give is no measurement). YES when one or more did, even a partial one; NO otherwise.
 */
function liquidationDecision(frozen: Record<string, unknown>, keys: readonly MarketSubjectKey[], evidence: readonly EvidenceRow[]): Decision | null {
  const terms = liquidationTermsOf(frozen);
  const [trader] = keys;
  if (terms === null || frozen.window !== "fills" || frozen.measure !== "liquidations" || keys.length !== 1 || trader === undefined || !isSubjectKey(trader)) return null;
  const start = evidence.find((row) => row.subject === trader && row.observation === "start");
  const end = evidence.find((row) => row.subject === trader && row.observation === "end");
  if (start === undefined || end === undefined || !isDecimal(start.value) || !/^\d{1,9}$/.test(end.value)) return null;
  if (end.sourceAt.getTime() <= start.sourceAt.getTime()) return null;
  if (end.rawText === null) return null;
  if (end.rawText !== undefined && liquidationCountOf(end.rawText, trader.slice("hl:".length), terms) !== Number(end.value)) return null;
  return { side: Number(end.value) > 0 ? "yes" : "no", values: [{ subject: trader, start: start.value, end: end.value, change: end.value }] };
}

/**
 * PRICE TOUCH, decided from the stored candles: the window's highest high (up) or lowest low (down), recomputed from the
 * stored answer over the frozen window that ends at the reading's own time. YES when it is at or beyond the level.
 */
function touchDecision(frozen: Record<string, unknown>, keys: readonly MarketSubjectKey[], evidence: readonly EvidenceRow[]): Decision | null {
  const terms = touchTermsOf(frozen);
  const minutes = frozen.windowMinutes;
  if (terms === null || frozen.window !== "candles5m" || frozen.measure !== "extreme" || typeof minutes !== "number" || !Number.isSafeInteger(minutes) || minutes <= 0) return null;
  const coin = assetKeyOf(terms.asset);
  if (keys.length !== 1 || keys[0] !== coin) return null;
  const start = evidence.find((row) => row.subject === coin && row.observation === "start");
  const end = evidence.find((row) => row.subject === coin && row.observation === "end");
  if (start === undefined || end === undefined || !isDecimal(start.value) || !isDecimal(end.value)) return null;
  if (end.sourceAt.getTime() <= start.sourceAt.getTime()) return null;
  if (end.rawText === null) return null;
  if (end.rawText !== undefined) {
    const to = end.sourceAt.getTime();
    const again = candleExtremeOf(end.rawText, terms.asset, to - minutes * MINUTE_MS, to, terms.direction);
    if (again === null || decimalCompare(again.extreme, end.value) !== 0) return null;
  }
  const reached = decimalCompare(end.value, terms.level);
  const side: PredictSide = terms.direction === "up" ? (reached >= 0 ? "yes" : "no") : reached <= 0 ? "yes" : "no";
  return { side, values: [{ subject: coin, start: start.value, end: end.value, change: decimalChange(start.value, end.value) }] };
}

/**
 * TRADER VS A COIN, decided exactly. With the trader's PnL P and account value E at the start (0) and the end (1), and
 * the coin's price X:
 *
 *   the money moved in (out, negative) over the window   F = (E1 - E0) - (P1 - P0)   (the data gate: to the cent)
 *   the trader's return, simple Dietz                    r = (P1 - P0) / (E0 + F/2) = 2(P1 - P0) / (E0 + E1 - (P1 - P0))
 *   the coin's return                                    x = (X1 - X0) / X0
 *
 * YES when r > x, which with B = E0 + E1 - (P1 - P0) > 0 and X0 > 0 is 2(P1 - P0) X0 > (X1 - X0) B: integers at one
 * scale, no division, no rounding. B <= 0 (no money in the account over the window) pays NO; so does a tie.
 */
function versusAssetDecision(frozen: Record<string, unknown>, keys: readonly MarketSubjectKey[], evidence: readonly EvidenceRow[]): Decision | null {
  if (frozen.window !== "allTime" || frozen.measure !== "return" || frozen.priceSource !== "hyperliquid.oracle") return null;
  const [trader, coin] = keys;
  if (keys.length !== 2 || trader === undefined || coin === undefined || !isSubjectKey(trader) || !isAssetKey(coin)) return null;
  const at = (key: MarketSubjectKey, observation: string) => evidence.find((row) => row.subject === key && row.observation === observation);
  const p0 = at(trader, "start");
  const p1 = at(trader, "end");
  const e0 = at(trader, equityObservationOf("start"));
  const e1 = at(trader, equityObservationOf("end"));
  const x0 = at(coin, "start");
  const x1 = at(coin, "end");
  if (p0 === undefined || p1 === undefined || e0 === undefined || e1 === undefined || x0 === undefined || x1 === undefined) return null;
  if (![p0, p1, e0, e1, x0, x1].every((row) => isDecimal(row.value))) return null;
  // The PnL and the account value of one reading come from ONE answer: the same sha256 and the same moment. Rows paired
  // by name alone could mix two answers (an older build's PnL row topped up by a newer build's account value), and that
  // is no measurement.
  const oneAnswer = (pnl: EvidenceRow, equity: EvidenceRow) => pnl.sha256 !== undefined && pnl.sha256 === equity.sha256 && pnl.sourceAt.getTime() === equity.sourceAt.getTime();
  if (!oneAnswer(p0, e0) || !oneAnswer(p1, e1)) return null;
  // A change needs an end measured after its start; anything else is no measurement at all.
  if (p1.sourceAt.getTime() <= p0.sourceAt.getTime() || x1.sourceAt.getTime() <= x0.sourceAt.getTime()) return null;
  const priceStart = scaled(x0.value);
  const priceEnd = scaled(x1.value);
  if (priceStart <= 0n || priceEnd <= 0n) return null;
  const pnlChange = scaled(p1.value) - scaled(p0.value);
  const base = scaled(e0.value) + scaled(e1.value) - pnlChange;
  const priceChange = priceEnd - priceStart;
  const side: PredictSide = base > 0n && 2n * pnlChange * priceStart > priceChange * base ? "yes" : "no";
  return {
    side,
    values: [
      { subject: trader, start: p0.value, end: p1.value, change: textOf(pnlChange), ...(base > 0n ? { return: fractionText(2n * pnlChange, base) } : {}) },
      { subject: coin, start: x0.value, end: x1.value, change: textOf(priceChange), return: fractionText(priceChange, priceStart) },
    ],
  };
}

/** The observations a decision reads, for the settle's query: the start and end readings, and the account values beside
 *  them (versus_asset). */
export const DECISION_OBSERVATIONS = ["start", "end", equityObservationOf("start"), equityObservationOf("end")] as const;
