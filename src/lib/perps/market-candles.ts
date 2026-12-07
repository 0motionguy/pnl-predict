/**
 * SHIM for the app's perps candle feed (screen.ts reads it for a market page's coin chart). In the app a job stores
 * Hyperliquid's five-minute candles for a fixed set of coins and this reads the last eight hours of them back from the
 * store. That feed is not part of this repository, so the read here answers what the app answers for a coin it holds no
 * candles for: `unavailable`, with no bars, and the market page draws no coin chart. The types are the app's.
 */

export type PerpMarketCandle = { start_at: string; end_at: string; open: string; high: string; low: string; close: string; volume: string; trades: number };

export type PerpMarketCandles = {
  market: string;
  interval: "5m";
  source: "hyperliquid";
  basis: "trade_ohlc";
  as_of: string;
  observed_at: string | null;
  status: "fresh" | "stale" | "unavailable" | "unsupported";
  expected_bars: number;
  missing_bars: number;
  from: string;
  to: string;
  bars: PerpMarketCandle[];
  current: PerpMarketCandle | null;
};

const CANDLE_MS = 300_000;
const CANDLE_COUNT = 96;

export async function readPerpMarketCandles(market: string, now = Date.now()): Promise<PerpMarketCandles> {
  const to = Math.floor(now / CANDLE_MS) * CANDLE_MS;
  const from = to - CANDLE_COUNT * CANDLE_MS;
  const iso = (ms: number) => new Date(ms).toISOString();
  return {
    market,
    interval: "5m",
    source: "hyperliquid",
    basis: "trade_ohlc",
    as_of: iso(now),
    observed_at: null,
    status: "unavailable",
    expected_bars: CANDLE_COUNT,
    missing_bars: CANDLE_COUNT,
    from: iso(from),
    to: iso(to),
    bars: [],
    current: null,
  };
}
