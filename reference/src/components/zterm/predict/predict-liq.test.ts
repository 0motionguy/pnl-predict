import { describe, expect, it } from "vitest";

import { liquidationGap, markOf, type TraderFill, type TraderPosition } from "@/lib/predict/form-view";

import { axisMarks, mergeFills } from "./predict-players";

// A liquidation market's page shows the liquidation price and the distance to it, and never five identical
// "Buy ETH 03:50" rows under it.
describe("a liquidation market's figures", () => {
  const short: TraderPosition = { coin: "ETH", side: "short", valueUsd: 12_600_000, unrealizedPnl: -828_000, leverage: 25, entryPx: 1_316, liquidationPx: 2_404, size: 8_939 };

  it("values the position at its mark and says how far the price must move to liquidate it", () => {
    expect(markOf(short)).toBeCloseTo(1_409.55, 1);
    // A short is liquidated when the price rises to its liquidation price.
    expect(liquidationGap(short)).toBeCloseTo(2_404 / (12_600_000 / 8_939) - 1, 6);
    // A long when it falls: the gap is negative.
    expect(liquidationGap({ ...short, side: "long", liquidationPx: 1_000 })).toBeLessThan(0);
  });

  it("says nothing it cannot work out", () => {
    expect(markOf({ ...short, size: null })).toBeNull();
    expect(markOf({ ...short, size: undefined })).toBeNull();
    expect(liquidationGap({ ...short, liquidationPx: null })).toBeNull();
    expect(liquidationGap({ ...short, valueUsd: null })).toBeNull();
  });

  it("sums the pieces of one fill: one coin, side, price and minute", () => {
    const at = "2026-12-06T03:50:12.000Z";
    const fill = (over: Partial<TraderFill>): TraderFill => ({ coin: "ETH", side: "buy", px: 1_302, sz: 1, at, closedPnl: -10, ...over });
    const merged = mergeFills([fill({}), fill({ at: "2026-12-06T03:50:40.000Z" }), fill({ sz: 2 }), fill({ px: 1_303 }), fill({ side: "sell" })]);
    expect(merged.map((one) => [one.side, one.px, one.sz, one.closedPnl])).toEqual([
      ["buy", 1_302, 4, -30],
      ["buy", 1_303, 1, -10],
      ["sell", 1_302, 1, -10],
    ]);
  });
});

describe("the prices named at a chart's edge", () => {
  it("names the level, the last price and the range's ends, never two on one another", () => {
    expect(axisMarks(100, 0, 50, 90).map((m) => m.k)).toEqual(["lvl", "now", "hi", "lo"]);
    // The last price at the top of the range: the top is not named twice.
    expect(axisMarks(100, 0, 99, null).map((m) => m.k)).toEqual(["now", "lo"]);
  });
});
