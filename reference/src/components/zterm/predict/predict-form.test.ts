import { describe, expect, it } from "vitest";

import { predictFixtures } from "@/lib/predict/fixtures";
import { returnOf, type FormBySubject } from "@/lib/predict/form-view";

import { formNow, testDollars } from "./predict-format";
import { hubCells } from "./predict-hub";
import { sampleForm } from "./predict-sample";

const NOW = new Date("2026-12-06T09:00:00.000Z");

// A chance alone does not say what it is a chance of. Each side's figure says what it is: a coin's day, a trader's return against a coin, a trader's dollars against a trader.
describe("each side's figure as it stands now", () => {
  const { markets } = predictFixtures(NOW);
  const vsCoin = markets.find((one) => one.slug === "fixture-a-vs-btc-24h")!;
  const vsTrader = markets.find((one) => one.slug === "fixture-a-vs-b-24h")!;
  const trader = (pnl24: number | null, ret: number | null) => ({
    kind: "trader" as const,
    pnl: { "24h": pnl24, "7d": null, "30d": null },
    return24h: ret,
    accountValue: null,
    rank: null,
    unrealizedPnl: null,
    positions: [],
    fills: [],
    at: NOW.toISOString(),
  });

  it("gives a coin its 24-hour change and a trader against a coin their 24-hour return", () => {
    const form: FormBySubject = {
      [vsCoin.subjects[0]!.key]: trader(4_200, 0.031),
      [vsCoin.subjects[1]!.key]: { kind: "coin", asset: "BTC", price: 89_000, change24h: -0.0075, at: NOW.toISOString(), series: [] },
    };
    expect(formNow(vsCoin, form, "yes")).toEqual({ text: "+3.10%", value: 0.031, label: "24h" });
    expect(formNow(vsCoin, form, "no")).toMatchObject({ value: -0.0075, label: "24h" });
  });

  it("never sets a trader's dollars against a coin's per cent: without a return the card keeps its chances", () => {
    const form: FormBySubject = { [vsCoin.subjects[0]!.key]: trader(-87_308, null) };
    expect(formNow(vsCoin, form, "yes")).toBeNull();
  });

  it("gives a trader against a trader their 24-hour PnL in dollars", () => {
    const form: FormBySubject = { [vsTrader.subjects[0]!.key]: trader(-12_500, -0.2) };
    expect(formNow(vsTrader, form, "yes")).toMatchObject({ value: -12_500, label: "24h PnL" });
  });

  it("says nothing for a side with nothing stored, so the card keeps the chance", () => {
    expect(formNow(vsTrader, {}, "yes")).toBeNull();
    expect(formNow(vsTrader, undefined, "no")).toBeNull();
    expect(formNow(vsTrader, { [vsTrader.subjects[0]!.key]: trader(null, null) }, "yes")).toBeNull();
  });
});

describe("the figures under them", () => {
  it("works a return out of the PnL and the account it ended on", () => {
    expect(returnOf(10, 110)).toBeCloseTo(0.1);
    expect(returnOf(-50, 50)).toBeCloseTo(-0.5);
    expect(returnOf(null, 100)).toBeNull();
    expect(returnOf(10, null)).toBeNull();
    expect(returnOf(100, 100)).toBeNull();
    // An emptied account: the money left, it was not all lost.
    expect(returnOf(-87_308, 0)).toBeNull();
  });

  it("prints test dollars whole and short", () => {
    expect(testDollars(75)).toBe("$75");
    expect(testDollars(1_200)).toBe("$1.2k");
    expect(testDollars(2_000)).toBe("$2k");
  });
});

describe("the sample form", () => {
  it("fills only fixture markets, every side of them, the same way each time", () => {
    const { markets } = predictFixtures(NOW);
    const form = sampleForm(markets, NOW.getTime());
    for (const market of markets) for (const subject of market.subjects) expect(form[subject.key]).toBeDefined();
    expect(sampleForm(markets, NOW.getTime())).toEqual(form);
    expect(sampleForm(markets.map((one) => {
      const live = { ...one };
      delete live.fixture;
      return live;
    }), NOW.getTime())).toEqual({});
  });
});

// The hub's figures bar: how many markets, how many picks.
describe("the hub's metric strip", () => {
  it("counts the markets by state and the booked picks in test dollars, never a figure nobody read", () => {
    const counts = { active: 7, closed: 3, resolved: 2 };
    const stats = { byMarket: {}, total: { picks: 41, wallets: 9, dollars: 1_250, claims: 4, paid: 310 } };
    expect(hubCells(counts, stats).map((one) => [one.l, one.v])).toEqual([
      ["taking picks", "7"],
      ["picks", "41"],
      ["test $ picked", "$1.3k"],
      ["settled", "2"],
      ["live races", "3"],
      ["test $ paid out", "$310"],
    ]);
    // Without the picks read, its three cells are left out, never drawn empty.
    expect(hubCells(counts, null).map((one) => one.l)).toEqual(["taking picks", "settled", "live races"]);
  });
});
