import "server-only";

import type { PricePoint } from "@/components/zterm/predict/predict-chart";
import { sampleCandles, sampleForm, sampleHistory, sampleStats } from "@/components/zterm/predict/predict-sample";
import { db } from "@/lib/db";
import type { PredictMarketView } from "@/lib/predict/contract";
import { predictFixtures } from "@/lib/predict/fixtures";
import type { FormBySubject } from "@/lib/predict/form-view";
import { readPredictForm } from "@/lib/predict/form";
import { listMarkets, marketBySlug } from "@/lib/predict/markets";
import { readPredictStats, type PredictStats } from "@/lib/predict/stats";
import { readPerpMarketCandles, type PerpMarketCandles } from "@/lib/perps/market-candles";
import { readPredictSwitch } from "@/lib/predict/port/switches";

/**
 * WHAT THE PREDICT SCREENS READ (/predict and /predict/<slug>). Stored markets only (markets.ts: Postgres, no chain
 * code), and only while Config `predict.on` holds `read`; otherwise null and the page answers the app's own "not found",
 * before any market table is read (the same answer /passes gives while its switch is off).
 *
 * `sample`: the labelled sample markets (fixtures.ts) for local screen work, asked with `?sample=1`. Outside production
 * only: in production the address answers as if the parameter were absent, and `predictFixtures` throws besides.
 */
export interface PredictScreenRead<T> {
  readAt: string;
  value: T;
}

export const sampleAsked = (value: string | string[] | undefined): boolean => process.env.NODE_ENV !== "production" && value === "1";

async function reading(sample: boolean): Promise<boolean> {
  if (sample) return true;
  const parsed = await readPredictSwitch().catch(() => null);
  return parsed?.on.has("read") === true;
}

/**
 * A LOCAL REPLAY of the live screens (the sample markets' invented figures read as fake on sight): with
 * `PNL_PREDICT_REPLAY_FILE` naming a file recorded from production's public markets, their stored prices and pick totals,
 * each trader's public Hyperliquid figures and the coins' five-minute candles, `?sample=1` draws that instead of the
 * fixtures. Outside production only, every market marked `fixture` so its ticket quotes the sample way and nothing can be
 * traded from it. Null when unset or unreadable, and the fixtures stand.
 */
type CandleRow = [t: number, o: number, h: number, l: number, c: number];
type Replay = { markets: PredictMarketView[]; history: Record<string, PricePoint[]>; stats: PredictStats; form: FormBySubject; candles: Record<string, CandleRow[]> };

async function replayRead(): Promise<Replay | null> {
  const file = process.env.NODE_ENV === "production" ? undefined : process.env.PNL_PREDICT_REPLAY_FILE;
  if (file === undefined || file === "") return null;
  try {
    const { readFile } = await import("node:fs/promises");
    const doc = JSON.parse(await readFile(file, "utf8")) as Replay;
    return { ...doc, markets: doc.markets.map((one) => ({ ...one, fixture: true })) };
  } catch {
    return null;
  }
}

/** The replay's last eight hours of a coin's candles, in the candle feed's shape. */
function replayCandles(rows: readonly CandleRow[] | undefined, coin: string): PerpMarketCandles | null {
  if (rows === undefined || rows.length === 0) return null;
  const iso = (ms: number) => new Date(ms).toISOString();
  const bars = rows.slice(-96).map(([t, o, h, l, c]) => ({ start_at: iso(t), end_at: iso(t + 300_000), open: String(o), high: String(h), low: String(l), close: String(c), volume: "0", trades: 0 }));
  return {
    market: coin, interval: "5m", source: "hyperliquid", basis: "trade_ohlc", as_of: bars.at(-1)!.end_at, observed_at: bars.at(-1)!.end_at, status: "fresh",
    expected_bars: bars.length, missing_bars: 0, from: bars[0]!.start_at, to: bars.at(-1)!.end_at, bars, current: null,
  };
}

/** What beside the markets a screen shows: each side's form (form.ts) and the picks taken (stats.ts). A failed read of
 *  either shows nothing in its place, never a zero and never a broken page. */
export type PredictExtras = { form: FormBySubject; stats: PredictStats | null };

const NO_STATS: PredictStats | null = null;
const NO_FORM: FormBySubject = {};

export async function predictHubRead(now: Date, sample: boolean): Promise<(PredictScreenRead<PredictMarketView[]> & PredictExtras) | null> {
  if (!(await reading(sample))) return null;
  const replay = sample ? await replayRead() : null;
  if (replay !== null) return { readAt: now.toISOString(), value: replay.markets, form: replay.form, stats: replay.stats };
  const markets = sample ? predictFixtures(now).markets : await listMarkets();
  const [form, stats] = sample
    ? [sampleForm(markets, now.getTime()), sampleStats(markets)]
    : await Promise.all([readPredictForm(markets).catch(() => NO_FORM), readPredictStats().catch(() => NO_STATS)]);
  return { readAt: now.toISOString(), value: markets, form, stats };
}

/** How many stored prices the chart draws at most: a day of one-a-minute reads, the newest. */
const HISTORY_LIMIT = 1_440;

/**
 * The coin whose five-minute candles a market's page draws: the coin a trader races against, the coin a price market asks
 * about, or the coin of the position a liquidation market watches (the perps terminal's stored feed; a coin it does not
 * store draws none).
 */
const chartCoin = (market: PredictMarketView): string | null =>
  market.subjects.find((one) => one.kind === "asset")?.name ?? (market.template === "liquidation" ? (market.rules.coin ?? null) : null);

/** The other options of the field a market belongs to, in the hub's order, itself among them; none outside a field. */
const optionsOf = (market: PredictMarketView, all: readonly PredictMarketView[]): PredictMarketView[] =>
  market.group === null || market.group === undefined ? [] : all.filter((one) => one.group?.key === market.group!.key);

export async function predictMarketRead(
  slug: string,
  now: Date,
  sample: boolean,
): Promise<(PredictScreenRead<PredictMarketView> & PredictExtras & { history: PricePoint[]; candles: PerpMarketCandles | null; options: PredictMarketView[] }) | null> {
  if (!(await reading(sample))) return null;
  const replay = sample ? await replayRead() : null;
  if (replay !== null) {
    const one = replay.markets.find((m) => m.slug === slug);
    if (one === undefined) return null;
    const coin = chartCoin(one);
    return {
      readAt: now.toISOString(), value: one, history: replay.history[one.id] ?? [], form: replay.form, stats: replay.stats,
      candles: coin === null ? null : replayCandles(replay.candles[coin], coin), options: optionsOf(one, replay.markets),
    };
  }
  const market = sample ? (predictFixtures(now).markets.find((one) => one.slug === slug) ?? null) : await marketBySlug(slug);
  if (market === null) return null;
  const coin = chartCoin(market);
  // A field's page lists every option of it (otherwise a five-way market reads as a Yes/No on one trader), one read of
  // the public list, only for a market that is one.
  const grouped = market.group === null || market.group === undefined;
  const [history, form, stats, candles, options] = await Promise.all([
    sample ? sampleHistory(market, now.getTime()) : storedHistory(market.id),
    sample ? sampleForm([market], now.getTime()) : readPredictForm([market], { fills: true }).catch(() => NO_FORM),
    sample ? sampleStats([market]) : readPredictStats().catch(() => NO_STATS),
    coin === null ? null : sample ? sampleCandles(coin, now.getTime()) : readPerpMarketCandles(coin, now.getTime()).catch(() => null),
    grouped ? [] : sample ? optionsOf(market, predictFixtures(now).markets) : listMarkets({ category: market.category }).then((all) => optionsOf(market, all)).catch(() => []),
  ]);
  return { readAt: now.toISOString(), value: market, history, form, stats, candles, options };
}

/**
 * The Yes prices the worker stored for a market, oldest first (`PredictPrice`, one a minute while picks are open),
 * after the market's OPENING price at its opening time: the price it was created at (`initialPriceBps`), which holds
 * until the first pick. Without it a round whose picks all came before the worker's first read drew a flat line and
 * "0.0 pts" while the price had moved 50 -> 56 -> 52. Only for a market created on the chain, and
 * only while the day of reads still reaches back to the opening.
 */
async function storedHistory(marketId: string): Promise<PricePoint[]> {
  const [rows, market] = await Promise.all([
    db().predictPrice.findMany({ where: { marketId }, orderBy: { at: "desc" }, take: HISTORY_LIMIT }),
    db().predictMarket.findUnique({ where: { id: marketId }, select: { opensAt: true, initialPriceBps: true, createSignature: true } }),
  ]);
  return withOpening(rows.reverse().map((row) => ({ at: row.at.toISOString(), yes: row.yes })), market, rows.length < HISTORY_LIMIT);
}

/** Puts the opening price first when it is older than every stored read. Pure, so the rule is pinned by a test. */
export function withOpening(
  points: PricePoint[],
  market: { opensAt: Date; initialPriceBps: number; createSignature: string | null } | null,
  reachesOpening: boolean,
): PricePoint[] {
  if (market === null || market.createSignature === null || !reachesOpening) return points;
  const opening = { at: market.opensAt.toISOString(), yes: market.initialPriceBps / 10_000 };
  const first = points[0];
  return first === undefined || Date.parse(first.at) > market.opensAt.getTime() ? [opening, ...points] : points;
}
