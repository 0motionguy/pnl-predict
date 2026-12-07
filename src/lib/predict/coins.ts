import "server-only";

import { db } from "@/lib/db";
import { PREDICT_ASSETS, type PredictAsset } from "@/lib/predict/contract";
import { readPrices } from "@/lib/predict/result";

/**
 * THE COINS A MARKET IS MEASURED AGAINST, as the screens show them (a trader against BTC shows a BTC chart). Each
 * listed coin's price and its 24-hour change,
 * Hyperliquid's own figures (`metaAndAssetCtxs`: `markPx`, `prevDayPx`), stored by the Predict worker at most once every
 * five minutes in Config `predict.coins`, so a page never calls Hyperliquid (a public read serves stored data, never
 * an upstream call). The same read keeps a day of five-minute prices per coin for the market page's line.
 *
 * One read costs 20 weight, once per five minutes while any listed market is measured against a coin.
 */
export const COINS_KEY = "predict.coins";
export const COINS_EVERY_MS = 5 * 60_000;
const DAY_MS = 86_400_000;
const MAX_POINTS = 300;

export type CoinNow = { asset: PredictAsset; price: number; prevDay: number; at: string; series: [at: number, price: number][] };
export type StoredCoins = { at: string; coins: Partial<Record<PredictAsset, CoinNow>> };

const positive = (value: unknown): number | null => {
  const n = typeof value === "string" ? Number(value) : NaN;
  return Number.isFinite(n) && n > 0 ? n : null;
};

/** Each listed coin's mark and its price a day ago from a raw `metaAndAssetCtxs` answer; a coin it does not hold is left out. Pure. */
export function coinTicksOf(rawText: string): Partial<Record<PredictAsset, { price: number; prevDay: number }>> {
  let answer: unknown;
  try {
    answer = JSON.parse(rawText);
  } catch {
    return {};
  }
  if (!Array.isArray(answer) || answer.length < 2) return {};
  const [meta, contexts] = answer as [unknown, unknown];
  const universe = meta !== null && typeof meta === "object" ? (meta as Record<string, unknown>).universe : undefined;
  if (!Array.isArray(universe) || !Array.isArray(contexts)) return {};
  const out: Partial<Record<PredictAsset, { price: number; prevDay: number }>> = {};
  for (const asset of PREDICT_ASSETS) {
    const index = universe.findIndex((one) => one !== null && typeof one === "object" && (one as Record<string, unknown>).name === asset);
    const context = index < 0 ? null : (contexts[index] as Record<string, unknown> | null);
    if (context === null || typeof context !== "object") continue;
    const price = positive(context.markPx) ?? positive(context.oraclePx);
    const prevDay = positive(context.prevDayPx);
    if (price !== null && prevDay !== null) out[asset] = { price, prevDay };
  }
  return out;
}

/** The stored coins, or an empty set when none were stored or the row does not parse. Pure. */
export function parseStoredCoins(raw: string | null | undefined): StoredCoins {
  if (raw == null || raw.length > 200_000) return { at: new Date(0).toISOString(), coins: {} };
  try {
    const data = JSON.parse(raw) as StoredCoins;
    if (typeof data?.at !== "string" || data.coins === null || typeof data.coins !== "object") return { at: new Date(0).toISOString(), coins: {} };
    const coins: StoredCoins["coins"] = {};
    for (const asset of PREDICT_ASSETS) {
      const one = data.coins[asset];
      if (one === undefined || !(one.price > 0) || !(one.prevDay > 0) || !Array.isArray(one.series)) continue;
      coins[asset] = { asset, price: one.price, prevDay: one.prevDay, at: String(one.at), series: one.series.filter((p) => Array.isArray(p) && Number.isFinite(p[0]) && p[1] > 0).slice(-MAX_POINTS) };
    }
    return { at: data.at, coins };
  } catch {
    return { at: new Date(0).toISOString(), coins: {} };
  }
}

/** The next stored set: today's ticks on top of what was stored, each coin's line kept to the last day. Pure. */
export function nextCoins(prior: StoredCoins, ticks: Partial<Record<PredictAsset, { price: number; prevDay: number }>>, now: Date): StoredCoins {
  const at = now.toISOString();
  const coins: StoredCoins["coins"] = { ...prior.coins };
  for (const asset of PREDICT_ASSETS) {
    const tick = ticks[asset];
    if (tick === undefined) continue;
    const series = (prior.coins[asset]?.series ?? []).filter(([t]) => t > now.getTime() - DAY_MS && t < now.getTime());
    coins[asset] = { asset, price: tick.price, prevDay: tick.prevDay, at, series: [...series, [now.getTime(), tick.price] as [number, number]].slice(-MAX_POINTS) };
  }
  return { at, coins };
}

export async function readStoredCoins(): Promise<StoredCoins> {
  const row = await db().config.findUnique({ where: { key: COINS_KEY }, select: { value: true } });
  return parseStoredCoins(row?.value);
}

/**
 * The worker's pass: one Hyperliquid read when a listed market that is not final is measured against a coin and the stored
 * set is five minutes old. Answers whether it read.
 */
export async function storeCoins(now: Date, deadline: number): Promise<boolean> {
  if (Date.now() > deadline) return false;
  const wanted = await db().predictMarket.count({ where: { template: "versus_asset", status: { notIn: ["resolved", "void"] } } });
  if (wanted === 0) return false;
  const prior = await readStoredCoins();
  if (now.getTime() - Date.parse(prior.at) < COINS_EVERY_MS) return false;
  const raw = await readPrices();
  if (!raw.ok) return false;
  const ticks = coinTicksOf(raw.rawText);
  if (Object.keys(ticks).length === 0) return false;
  const value = JSON.stringify(nextCoins(prior, ticks, now));
  await db().config.upsert({ where: { key: COINS_KEY }, create: { key: COINS_KEY, value }, update: { value } });
  return true;
}
