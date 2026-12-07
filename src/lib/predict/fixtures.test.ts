import { afterEach, describe, expect, it, vi } from "vitest";

import { MIN_MARKET_SECONDS, PREDICT_STATUSES, quoteRequest, statusFilterOf } from "./contract";
import { predictFixtures } from "./fixtures";

const NOW = new Date("2026-12-05T10:00:00.000Z");
const cents = (value: string) => {
  const [whole, fraction = ""] = value.replace("-", "").split(".");
  const abs = BigInt(whole!) * 100n + BigInt((fraction + "00").slice(0, 2));
  return value.startsWith("-") ? -abs : abs;
};

describe("Predict fixtures (local screen work only)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("throws in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(() => predictFixtures(NOW)).toThrow(/never served in production/);
  });

  it("marks every market and the index, names no real trader, and covers every listed status", () => {
    const { markets, index } = predictFixtures(NOW);
    expect(index.fixture).toBe(true);
    for (const market of markets) {
      expect(market.fixture).toBe(true);
      expect(statusFilterOf(market.status)).not.toBeNull();
      for (const subject of market.subjects) {
        // A trader is a fixture trader; a coin is named by its ticker (versus_asset).
        expect(subject.name).toMatch(subject.kind === "trader" ? /^Fixture trader [A-Z]$/ : /^(BTC|SOL)$/);
        expect(subject.handle).toBeNull();
      }
      expect(market.beneficiaries.every((key) => market.subjects.some((s) => s.key === key))).toBe(true);
    }
    expect(new Set(markets.map((m) => m.status))).toEqual(new Set(PREDICT_STATUSES.filter((s) => s !== "draft" && s !== "closed")));
    expect(new Set(markets.map((m) => m.id)).size).toBe(markets.length);
  });

  it("keeps each market's clock in order and its window as long as its rules say", () => {
    for (const m of predictFixtures(NOW).markets) {
      const [opens, closes, from, observes, after] = [m.opensAt, m.closesAt, m.measureFrom, m.observesAt, m.resolvesAfter].map(Date.parse);
      expect(opens).toBeLessThan(closes!);
      expect(closes).toBeLessThanOrEqual(from!);
      expect(observes! - from!).toBe(m.rules.windowMinutes * 60_000);
      expect(after).toBeGreaterThanOrEqual(observes!);
      expect((closes! - opens!) / 1_000).toBeGreaterThanOrEqual(MIN_MARKET_SECONDS);
      expect(m.status === "open").toBe(closes! > NOW.getTime());
    }
  });

  it("states a result whose changes are its readings' differences, and a side its comparator gives", () => {
    const resolved = predictFixtures(NOW).markets.find((m) => m.status === "resolved")!;
    for (const value of resolved.result!.values) expect(cents(value.end) - cents(value.start)).toBe(cents(value.change));
    const [first, second] = resolved.result!.values;
    expect(resolved.result!.side).toBe(cents(first!.change) > cents(second!.change) ? "yes" : "no");
  });

  it("indexes every listed market by each trader except a void one, and quotes a market the quote call accepts", () => {
    const { markets, index, quote } = predictFixtures(NOW);
    const voided = markets.find((m) => m.status === "void")!;
    const listed = Object.values(index.byTrader).flat().map((entry) => entry!.id);
    expect(listed).not.toContain(voided.id);
    for (const m of markets.filter((x) => x.status !== "void")) expect(listed.filter((id) => id === m.id)).toHaveLength(m.subjects.filter((s) => s.kind === "trader").length);
    // A trader vs a coin is listed under its coin too, never under a trader key.
    const coins = Object.values(index.byInstrument).flat().map((entry) => entry!.id);
    expect(coins.sort()).toEqual(markets.filter((m) => m.template === "versus_asset" && m.status !== "void").map((m) => m.id).sort());
    expect(quoteRequest.safeParse({ market: quote.market, side: quote.side, amount: quote.amountIn }).success).toBe(true);
    expect(BigInt(quote.minOut)).toBeLessThan(BigInt(quote.tokensOut));
  });
});
