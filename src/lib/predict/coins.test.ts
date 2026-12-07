import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: () => { throw new Error("no database in this test"); } }));
vi.mock("@/lib/predict/result", () => ({ readPrices: () => { throw new Error("no upstream in this test"); } }));

const { coinTicksOf, nextCoins, parseStoredCoins } = await import("./coins");

// The shape Hyperliquid's `metaAndAssetCtxs` answers: the universe's names, then each one's context in the same order.
const raw = (contexts: Record<string, unknown>[], names = ["BTC", "ETH", "SOL"]) => JSON.stringify([{ universe: names.map((name) => ({ name })) }, contexts]);

describe("the coins' ticks from one metaAndAssetCtxs answer", () => {
  it("reads each listed coin's mark and its price a day ago, by its place in the universe", () => {
    const ticks = coinTicksOf(raw([{ markPx: "89000.5", prevDayPx: "87000" }, { markPx: "3100", prevDayPx: "3000" }, { markPx: "141.2", prevDayPx: "150" }]));
    expect(ticks).toEqual({ BTC: { price: 89000.5, prevDay: 87000 }, SOL: { price: 141.2, prevDay: 150 } });
  });

  it("falls back to the oracle price, and leaves out a coin without a usable figure", () => {
    const ticks = coinTicksOf(raw([{ oraclePx: "88000", prevDayPx: "87000" }, {}, { markPx: "0", prevDayPx: "150" }]));
    expect(ticks).toEqual({ BTC: { price: 88000, prevDay: 87000 } });
  });

  it("answers nothing for an answer it cannot read", () => {
    expect(coinTicksOf("not json")).toEqual({});
    expect(coinTicksOf(JSON.stringify({ error: "rate limited" }))).toEqual({});
    expect(coinTicksOf(JSON.stringify([{ universe: "x" }, []]))).toEqual({});
  });
});

describe("the stored coins", () => {
  const now = new Date("2026-12-06T09:00:00.000Z");
  const t = now.getTime();

  it("adds the new price to each coin's line and keeps the line to the last day", () => {
    const prior = parseStoredCoins(
      JSON.stringify({
        at: "2026-12-06T08:55:00.000Z",
        coins: { BTC: { asset: "BTC", price: 88_900, prevDay: 87_000, at: "2026-12-06T08:55:00.000Z", series: [[t - 90_000_000, 80_000], [t - 300_000, 88_900]] } },
      }),
    );
    const next = nextCoins(prior, { BTC: { price: 89_000, prevDay: 87_100 }, SOL: { price: 141, prevDay: 150 } }, now);
    expect(next.at).toBe(now.toISOString());
    expect(next.coins.BTC).toEqual({ asset: "BTC", price: 89_000, prevDay: 87_100, at: now.toISOString(), series: [[t - 300_000, 88_900], [t, 89_000]] });
    expect(next.coins.SOL?.series).toEqual([[t, 141]]);
  });

  it("keeps a coin the new read missed as it was", () => {
    const prior = nextCoins(parseStoredCoins(null), { SOL: { price: 140, prevDay: 150 } }, new Date(t - 300_000));
    expect(nextCoins(prior, { BTC: { price: 89_000, prevDay: 87_000 } }, now).coins.SOL).toEqual(prior.coins.SOL);
  });

  it("reads a missing, broken or foreign row as no coins", () => {
    expect(parseStoredCoins(null).coins).toEqual({});
    expect(parseStoredCoins("{").coins).toEqual({});
    expect(parseStoredCoins(JSON.stringify({ at: "x", coins: { BTC: { price: -1, prevDay: 1, series: [] } } })).coins).toEqual({});
  });
});
