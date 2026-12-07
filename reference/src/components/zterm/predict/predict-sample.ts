import { ENGINE_FEE_BPS, MICRO_PER_DOLLAR, type PredictMarketView, type PredictQuote, type PredictSide } from "@/lib/predict/contract";

import type { FormBySubject } from "@/lib/predict/form-view";
import type { PerpMarketCandles } from "@/lib/perps/market-candles";
import type { MarketPicks, PredictStats } from "@/lib/predict/stats";

import recorded from "./predict-sample-coins.json";

import { sidePrice } from "./predict-format";

/**
 * A SAMPLE QUOTE for the sample markets (local screen work only; `predictFixtures` throws in production, so no market this
 * reaches is ever served). The ticket labels it "Sample quote". It follows the shape of a real one: the engine's 2% off the
 * dollars in, the price moving against the pick by the pick's share of an assumed 200-dollar seed, tokens bought at the
 * average of the price before and after. Calibrated on the fixture's own quote ($25 YES at 57¢: 42.29 tokens, 2.63% impact).
 * A live market's ticket never uses it: its quote is the server's (`POST /api/v2/predict/quote`).
 */
const SAMPLE_SEED_DOLLARS = 200;
const SAMPLE_DEPTH = 0.122;

export function sampleQuote(market: PredictMarketView, side: PredictSide, dollarsIn: number, now: number): PredictQuote | null {
  if (market.fixture !== true || market.price === null) return null;
  const amountIn = BigInt(Math.round(dollarsIn)) * MICRO_PER_DOLLAR;
  const fee = (amountIn * BigInt(ENGINE_FEE_BPS)) / 10_000n;
  const net = Number(amountIn - fee) / Number(MICRO_PER_DOLLAR);
  const before = sidePrice(market.price.yes, side);
  const move = Math.min(0.97 - before, (SAMPLE_DEPTH * net) / SAMPLE_SEED_DOLLARS);
  const after = before + Math.max(0, move);
  const out = BigInt(Math.floor((net / ((before + after) / 2)) * Number(MICRO_PER_DOLLAR)));
  return {
    market: market.id,
    side,
    amountIn: amountIn.toString(),
    tokensOut: out.toString(),
    fee: fee.toString(),
    priceBefore: before,
    priceAfter: after,
    impactBps: Math.round(((after - before) / before) * 10_000),
    minOut: ((out * 99n) / 100n).toString(),
    maxLoss: amountIn.toString(),
    networkCost: { lamports: 10_000, paidBy: "pnl" },
    expiresAt: new Date(now + 20_000).toISOString(),
  };
}

/**
 * A SAMPLE PRICE HISTORY for a sample market (labelled sample data, local screen work only): a seeded walk every five
 * minutes from 50% when picks opened to the market's own last price, ending at it. A live market's history is the stored
 * one (`PredictPrice`); this never stands in for it.
 */
export function sampleHistory(market: PredictMarketView, now: number): { at: string; yes: number }[] {
  if (market.fixture !== true || market.price === null) return [];
  const from = Date.parse(market.opensAt);
  const to = Math.min(now, Date.parse(market.closesAt));
  const step = 5 * 60_000;
  const n = Math.max(2, Math.floor((to - from) / step));
  let seed = [...market.id].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
  const rand = () => {
    seed = (seed * 1_664_525 + 1_013_904_223) >>> 0;
    return seed / 2 ** 32 - 0.5;
  };
  const steps = Array.from({ length: n }, () => rand() * 0.035);
  const drift = steps.reduce((a, b) => a + b, 0);
  const target = market.price.yes - 0.5;
  const out: { at: string; yes: number }[] = [];
  let p = 0.5;
  out.push({ at: new Date(from).toISOString(), yes: p });
  for (let i = 0; i < n; i += 1) {
    // A walk bent so it lands on the market's last price: each step carries its share of the gap.
    p += steps[i]! + (target - drift) / n;
    out.push({ at: new Date(i === n - 1 ? to : from + (i + 1) * step).toISOString(), yes: Math.min(0.97, Math.max(0.03, i === n - 1 ? market.price.yes : p)) });
  }
  return out;
}

/**
 * SAMPLE PICKS for the sample markets (labelled sample data, local screen work only, so the hub's strip is not half
 * empty on the samples): picks, wallets and test dollars fixed by each market's id, claims and payouts on a settled one.
 * A live market's figures are the booked trades' (stats.ts); this never stands in for them.
 */
export function sampleStats(markets: readonly PredictMarketView[]): PredictStats {
  const byMarket: Record<string, MarketPicks> = {};
  const total: MarketPicks = { picks: 0, wallets: 0, dollars: 0, claims: 0, paid: 0 };
  for (const market of markets) {
    if (market.fixture !== true || market.status === "draft") continue;
    const h = [...market.id].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 11);
    const picks = 14 + (h % 47);
    const wallets = Math.max(1, Math.round(picks * 0.7));
    const dollars = picks * (18 + ((h >>> 7) % 20));
    const settled = market.status === "resolved";
    const claims = settled ? Math.round(wallets * 0.45) : 0;
    const paid = settled ? Math.round(dollars * 0.9) : 0;
    byMarket[market.id] = { picks, wallets, dollars, claims, paid };
    total.picks += picks;
    total.wallets += wallets;
    total.dollars += dollars;
    total.claims += claims;
    total.paid += paid;
  }
  return { byMarket, total };
}

/**
 * SAMPLE FORM for the sample markets (local screen work only, under the page's "Sample data" label): every subject of a
 * fixture market gets invented figures of the stored shape, fixed by its key, so the screens can be seen without a perps
 * board or a coin read. Never for a live market: a market that is not a fixture gets nothing.
 */
export function sampleForm(markets: readonly PredictMarketView[], now: number): FormBySubject {
  const out: FormBySubject = {};
  for (const market of markets) {
    if (market.fixture !== true) continue;
    for (const subject of market.subjects) {
      let h = 0;
      for (const c of subject.key) h = (h * 31 + c.charCodeAt(0)) >>> 0;
      const r = (k: number) => (((h >>> k) % 1000) / 1000) * 2 - 1;
      if (subject.kind === "asset") {
        // The coin's line: Hyperliquid's own recorded five-minute closes (an invented curve reads as fake on sight),
        // moved in time so the newest close is now.
        const rows = recordedCoin(subject.name, now);
        if (rows.length === 0) continue;
        const series: [number, number][] = rows.map(([t, , , , c]) => [t + 300_000, c]);
        out[subject.key] = { kind: "coin", asset: subject.name, price: series.at(-1)![1], change24h: series.at(-1)![1] / rows[0]![1] - 1, at: new Date(now).toISOString(), series };
      } else {
        out[subject.key] = {
          kind: "trader",
          pnl: { "24h": Math.round(4_000 * r(1)), "7d": Math.round(25_000 * r(2)), "30d": Math.round(90_000 * r(4)) },
          return24h: 0.04 * r(1),
          accountValue: 120_000,
          rank: 1 + ((h >>> 6) % 40),
          unrealizedPnl: Math.round(3_000 * r(7)),
          // Each sample trader's own book, fixed by its key (never every trader holding the same two positions).
          positions: BOOK.filter((_, i) => ((h >>> (i + 3)) & 1) === 1 || i === h % BOOK.length).slice(0, 3).map((p, i) => ({
            coin: p.coin,
            side: ((h >>> (i + 11)) & 1) === 1 ? "short" : "long",
            valueUsd: Math.round(p.size * (0.4 + Math.abs(r(i + 12)) * 1.6)),
            unrealizedPnl: Math.round(p.size * 0.02 * r(i + 8)),
            leverage: [3, 5, 10, 20][(h >>> (i + 5)) % 4]!,
            entryPx: null,
          })),
          fills: (["BTC", "SOL"] as const).flatMap((coin, i) => {
            const rows = recordedCoin(coin, now);
            const back = 2 + ((h >>> (i + 4)) % 60);
            const bar = rows.at(-back);
            return bar === undefined ? [] : [{ coin, side: ((h >>> (i + 9)) & 1) === 1 ? ("sell" as const) : ("buy" as const), px: bar[4], sz: coin === "BTC" ? 0.2 + ((h >>> 3) % 9) / 10 : 40 + ((h >>> 5) % 200), at: new Date(bar[0] + 300_000).toISOString(), closedPnl: i === 0 ? 0 : Math.round(800 * r(10)) }];
          }),
          at: new Date(now).toISOString(),
        };
      }
    }
  }
  return out;
}

type CandleRow = [t: number, o: number, h: number, l: number, c: number];

/** The coins a sample trader's book is drawn from, each with a typical position size in dollars. */
const BOOK: readonly { coin: string; size: number }[] = [
  { coin: "BTC", size: 240_000 },
  { coin: "ETH", size: 120_000 },
  { coin: "SOL", size: 60_000 },
  { coin: "HYPE", size: 45_000 },
  { coin: "XRP", size: 30_000 },
  { coin: "SUI", size: 18_000 },
];

/** A coin's recorded five-minute candles (predict-sample-coins.json: Hyperliquid's public candleSnapshot, a day of them),
 *  moved in time so the newest one ends now. Empty for a coin that was not recorded. */
function recordedCoin(coin: string, now: number): CandleRow[] {
  const rows = (recorded.coins as Record<string, number[][] | undefined>)[coin];
  if (rows === undefined || rows.length === 0) return [];
  const last = rows.at(-1)![0]!;
  const shift = Math.floor(now / 300_000) * 300_000 - (last + 300_000);
  return rows.map(([t, o, h, l, c]) => [t! + shift, o!, h!, l!, c!]);
}

/** A sample market's coin candles, the last eight hours of the recorded day, in the candle feed's shape (local only). */
export function sampleCandles(coin: string, now: number): PerpMarketCandles | null {
  const rows = recordedCoin(coin, now).slice(-96);
  if (rows.length === 0) return null;
  const iso = (ms: number) => new Date(ms).toISOString();
  const bars = rows.map(([t, o, h, l, c]) => ({ start_at: iso(t), end_at: iso(t + 300_000), open: String(o), high: String(h), low: String(l), close: String(c), volume: "0", trades: 0 }));
  return {
    market: coin, interval: "5m", source: "hyperliquid", basis: "trade_ohlc", as_of: bars.at(-1)!.end_at, observed_at: bars.at(-1)!.end_at, status: "fresh",
    expected_bars: bars.length, missing_bars: 0, from: bars[0]!.start_at, to: bars.at(-1)!.end_at, bars, current: null,
  };
}
