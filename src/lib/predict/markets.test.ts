import { describe, expect, it, vi } from "vitest";

import type { PredictDecision } from "@/generated/prisma/client";

/**
 * A TRADER VS A COIN AS THE SCREENS READ IT (markets.ts `marketViewOf`): the coin is a subject named by its ticker, the
 * trader's account value rides on its PnL reading (never a reading of its own), and the result carries both returns.
 */

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: () => null }));

const { marketViewOf, RACE_POINTS, sharpFace, thinRace } = await import("./markets");
type Row = Parameters<typeof marketViewOf>[0];
type Evidence = NonNullable<Parameters<typeof marketViewOf>[1]>[number];

const A = `hl:0x${"a".repeat(40)}`;
const AT = new Date("2026-12-05T15:00:00.000Z");
const END = new Date(AT.getTime() + 24 * 3_600_000);

const row = {
  id: "m1",
  slug: "a-vs-btc",
  category: "perps",
  template: "versus_asset",
  round: false,
  question: "q",
  yesLabel: "Yes",
  noLabel: "No",
  subjects: [
    { kind: "trader", key: A, name: "Alpha", handle: "alpha", face: null, page: "/live/alpha" },
    // A stored coin row names its ticker by its key, whatever its name says.
    { kind: "asset", key: "px:BTC", name: "Bitcoin?", face: "/logos/tickers/BTC.png" },
    { kind: "asset", key: "px:DOGE", name: "DOGE" },
  ],
  rules: { comparator: "return_gt_asset" },
  beneficiaries: [A],
  opensAt: new Date(AT.getTime() - 6 * 3_600_000),
  closesAt: AT,
  measureFrom: AT,
  observesAt: END,
  resolvesAfter: END,
  status: "resolved",
  yesMint: null,
  noMint: null,
  marketAddress: "addr",
  engineMarketId: 1n,
  priceYes: null,
  priceReadAt: null,
  createSignature: null,
  initialPriceBps: 5_000,
} as unknown as Row;

const evidence = (subject: string, observation: string, value: string, at: Date): Evidence => ({
  id: `${subject}-${observation}`,
  subject,
  observation,
  role: observation.endsWith(":equity") ? "equity" : observation.startsWith("interim:") ? "interim" : observation,
  sourceAt: at,
  readAt: at,
  value,
  sha256: "0".repeat(64),
});

describe("a trader's X picture on a card", () => {
  it("asks X for the 400 px copy of a 48 px picture, and keeps every other link as it is", () => {
    expect(sharpFace("https://pbs.twimg.com/profile_images/1712/abc_normal.jpg")).toBe("https://pbs.twimg.com/profile_images/1712/abc_400x400.jpg");
    expect(sharpFace("https://pbs.twimg.com/profile_images/1712/A-b_normal.PNG")).toBe("https://pbs.twimg.com/profile_images/1712/A-b_400x400.PNG");
    for (const kept of [
      "https://pbs.twimg.com/profile_images/1712/abc_400x400.jpg",
      "https://pbs.twimg.com/profile_images/1712/abc_normal.jpg?v=1",
      "https://pbs.twimg.com/profile_banners/1712/abc_normal.jpg",
      "https://example.com/profile_images/abc_normal.jpg",
      "http://pbs.twimg.com/profile_images/1712/abc_normal.jpg",
    ])
      expect(sharpFace(kept)).toBe(kept);
    expect(sharpFace(null)).toBeNull();
  });

  it("is the picture a served trader wears", () => {
    const view = marketViewOf({ ...row, template: "head_to_head", subjects: [{ key: A, name: "A", face: "https://pbs.twimg.com/profile_images/9/a_normal.jpg" }] }, []);
    expect(view.subjects[0]?.face).toBe("https://pbs.twimg.com/profile_images/9/a_400x400.jpg");
  });
});

describe("a trader vs a coin, as the screens read it", () => {
  it("names the coin by its ticker, drops a coin it does not know, and keeps only the trader as a beneficiary", () => {
    const view = marketViewOf(row);
    expect(view.template).toBe("versus_asset");
    expect(view.subjects).toEqual([
      { kind: "trader", key: A, name: "Alpha", handle: "alpha", face: null, page: "/live/alpha" },
      { kind: "asset", key: "px:BTC", name: "BTC", handle: null, face: "/logos/tickers/BTC.png", page: null },
    ]);
    expect(view.beneficiaries).toEqual([A]);
  });

  it("puts the trader's account value on its PnL reading, and never shows an account value as a reading of its own", () => {
    const interim = "interim:2026-12-05T16:00:00.000Z";
    const view = marketViewOf(row, [
      evidence(A, "start", "50000", AT),
      evidence(A, "start:equity", "80000", AT),
      evidence("px:BTC", "start", "43000", AT),
      evidence(A, interim, "50500", AT),
      evidence(A, `${interim}:equity`, "80500", AT),
      evidence("px:BTC", interim, "42000", AT),
      evidence(A, "end", "48400", END),
      evidence("px:BTC", "end", "39990", END),
    ]);
    expect(view.readings.map((reading) => [reading.subject, reading.role, reading.value, reading.equity])).toEqual([
      [A, "start", "50000", "80000"],
      ["px:BTC", "start", "43000", undefined],
      [A, "interim", "50500", "80500"],
      ["px:BTC", "interim", "42000", undefined],
      // An end whose account value is not stored shows its PnL alone.
      [A, "end", "48400", undefined],
      ["px:BTC", "end", "39990", undefined],
    ]);
    expect(view.readings.find((reading) => reading.role === "interim")?.provisional).toBe(true);
  });

  it("carries both returns in the result, and drops a value whose subject is neither a trader nor a coin", () => {
    const decision = {
      marketId: "m1",
      side: "yes",
      decidedAt: END,
      evidenceVersion: 1,
      values: [
        { subject: A, start: "50000", end: "48400", change: "-1600", return: "-0.02" },
        { subject: "px:BTC", start: "43000", end: "39990", change: "-3010", return: "-0.07" },
        { subject: "px:ETH", start: "1", end: "2", change: "1" },
      ],
      resolvedAt: null,
      resolveSignature: null,
    } as unknown as PredictDecision;
    expect(marketViewOf(row, [], decision).result?.values).toEqual([
      { subject: A, start: "50000", end: "48400", change: "-1600", return: "-0.02" },
      { subject: "px:BTC", start: "43000", end: "39990", change: "-3010", return: "-0.07" },
    ]);
  });
});

/* THE HUB'S RACE: the list sends a running market's readings for its card's race, thinned so a 24h market's 96
   readings (twice over with the account value) never go to every visitor whole. */
describe("the readings a card's race is drawn from", () => {
  const at = (minute: number) => new Date(AT.getTime() + minute * 60_000);
  const rowsOf = (count: number) =>
    Array.from({ length: count }, (_, i) => {
      const observation = i === 0 ? "start" : `interim:${at(i * 15).toISOString()}`;
      return [
        { observation: `${observation}:equity`, sourceAt: at(i * 15), subject: A },
        { observation, sourceAt: at(i * 15), subject: A },
        { observation, sourceAt: new Date(at(i * 15).getTime() + 1_000), subject: "px:BTC" },
      ];
    }).flat();

  it("sends a short race whole", () => {
    const rows = rowsOf(RACE_POINTS);
    expect(thinRace(rows)).toEqual(rows);
  });

  it("keeps the start, the newest and evenly spaced readings between, each with its account value and the coin of the same minute", () => {
    const rows = rowsOf(97);
    const kept = thinRace(rows);
    const observations = [...new Set(kept.map((row) => row.observation.replace(/:equity$/, "")))];
    expect(observations).toHaveLength(RACE_POINTS);
    expect(observations[0]).toBe("start");
    expect(observations.at(-1)).toBe(`interim:${at(96 * 15).toISOString()}`);
    // Every kept observation keeps all three of its rows, in the stored order.
    expect(kept).toHaveLength(RACE_POINTS * 3);
    expect(kept).toEqual(rows.filter((row) => observations.includes(row.observation.replace(/:equity$/, ""))));
    // Evenly spaced: no gap between kept readings is more than twice the smallest.
    const minutes = observations.map((one) => (one === "start" ? 0 : (Date.parse(one.slice("interim:".length)) - AT.getTime()) / 60_000));
    const gaps = minutes.slice(1).map((m, i) => m - minutes[i]!);
    expect(Math.max(...gaps)).toBeLessThanOrEqual(2 * Math.min(...gaps));
  });

  it("asks for no more than it was told", () => {
    expect(new Set(thinRace(rowsOf(10), 3).map((row) => row.observation.replace(/:equity$/, ""))).size).toBe(3);
    expect(thinRace([])).toEqual([]);
  });
});
