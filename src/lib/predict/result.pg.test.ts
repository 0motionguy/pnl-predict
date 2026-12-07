import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Keypair } from "@solana/web3.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "@/generated/prisma/client";

/**
 * THE RESULT SERVICE ON A REAL POSTGRES (PGlite) WITH A SCRIPTED HYPERLIQUID: same evidence, same decision, tie = NO;
 * a missing or stale reading leaves the market awaiting its result. What holds: the reading is the last point of `perpAllTime` (never `perpDay`), kept as Hyperliquid
 * wrote it; every subject is read in one pass and stored together or not at all; a stored reading is never replaced;
 * a stale point, a point before the time it measures, two subjects more than a minute apart, or a reading past the
 * frozen grace store nothing; the decision comes from stored evidence in exact decimals.
 */

vi.mock("server-only", () => ({}));

const fake = vi.hoisted(() => ({ client: null as unknown as PrismaClient }));
vi.mock("@/lib/db", () => ({ db: () => fake.client }));
vi.mock("@/lib/observability/log", () => ({ log: () => undefined }));

const {
  allTimePnlOf,
  completeObservationsOf,
  DECISION_OBSERVATIONS,
  decimalChange,
  decimalCompare,
  decisionOf,
  equityObservationOf,
  fractionText,
  interimObservationOf,
  lastPointOf,
  oraclePriceOf,
  readPortfolio,
  readingComplete,
  readPrices,
  takeDueReadings,
  takeInterimReadings,
  takeReadings,
} = await import("./result");
const { listMarkets } = await import("./markets");

const A = `hl:0x${"a".repeat(40)}` as const;
const B = `hl:0x${"b".repeat(40)}` as const;
const START = new Date("2026-12-05T15:00:00.000Z");
const END = new Date(START.getTime() + 24 * 3_600_000);
const RULES = { version: 1, source: "hyperliquid.portfolio", window: "perpAllTime", measure: "change", comparator: "a_gt_b", threshold: null, tie: "no", windowMinutes: 1440, lateReadingMinutes: 120, unit: "USD", sentence: "s" };

/** A `portfolio` answer as Hyperliquid writes it (stage 0's shape), with a decoy `perpDay` that must never be read. */
const answer = (allTime: [number, string][]) =>
  JSON.stringify([
    ["day", { accountValueHistory: [[1, "10.0"]], pnlHistory: [[1, "5.0"]], vlm: "1.0" }],
    ["perpDay", { accountValueHistory: [[1, "10.0"]], pnlHistory: [[START.getTime(), "-999999.0"]], vlm: "1.0" }],
    ["perpAllTime", { accountValueHistory: [[1_793_659_680_040, "0.0"]], pnlHistory: allTime, vlm: "31541557.5599999987" }],
  ]);

/** A scripted Hyperliquid: per address, the last all-time point (value, its time) and when PNL's read returns. */
type Script = Map<string, { value: string; sourceAt: Date; readAt: Date } | "down">;
const scripted = (script: Script, asked: string[]) => async (address: string) => {
  asked.push(address);
  const entry = script.get(address);
  if (entry === undefined || entry === "down") return { ok: false as const, reason: "http_503" };
  return { ok: true as const, rawText: answer([[1_793_659_680_040, "0.0"], [entry.sourceAt.getTime(), entry.value]]), readAt: entry.readAt };
};
const addressOf = (key: string) => key.slice("hl:".length);

let pg: PGlite;
let server: PGLiteSocketServer;
let nextMarket = 1;

beforeAll(async () => {
  pg = new PGlite();
  server = new PGLiteSocketServer({ db: pg, host: "127.0.0.1", port: 0, maxConnections: 4 });
  await server.start();
  const { PrismaPg } = await import("@prisma/adapter-pg");
  const { PrismaClient } = await import("@/generated/prisma/client");
  fake.client = new PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:postgres@${server.getServerConn()}/postgres`, max: 2 }) });
  await pg.exec(readFileSync("prisma/sql/2026-12-05-zz-predict.sql", "utf8"));
  await pg.exec(readFileSync("prisma/sql/2026-12-05-zzz-predict-operator-and-rations.sql", "utf8"));
});

afterAll(async () => {
  await fake.client.$disconnect();
  await server.stop();
  await pg.close();
});

beforeEach(async () => {
  await pg.exec(`DELETE FROM "PredictEvidence"; DELETE FROM "PredictMarket"`);
});

async function market(over: { status?: string; measureFrom?: Date; observesAt?: Date; round?: boolean } = {}): Promise<string> {
  const n = nextMarket++;
  const measureFrom = over.measureFrom ?? START;
  const row = await fake.client.predictMarket.create({
    data: {
      slug: `r-${n}`, category: "trader_vs", template: "head_to_head", question: "q", yesLabel: "Yes", noLabel: "No",
      subjects: [{ key: A, name: "Alpha" }, { key: B, name: "Bravo" }], rules: RULES, beneficiaries: [A, B], status: over.status ?? "closed",
      opensAt: new Date(measureFrom.getTime() - 6 * 3_600_000), closesAt: measureFrom, measureFrom, observesAt: over.observesAt ?? new Date(measureFrom.getTime() + 24 * 3_600_000),
      resolvesAfter: over.observesAt ?? new Date(measureFrom.getTime() + 24 * 3_600_000), engineMarketId: BigInt(n), marketAddress: Keypair.generate().publicKey.toBase58(),
      authority: "auth", seedMicro: 200_000_000n, initialPriceBps: 5_000, createdBy: "op", round: over.round ?? false,
    },
  });
  return row.id;
}
const evidence = (marketId: string) => fake.client.predictEvidence.findMany({ where: { marketId }, orderBy: [{ observation: "desc" }, { subject: "asc" }] });
const status = async (id: string) => (await fake.client.predictMarket.findUniqueOrThrow({ where: { id } })).status;
/** Both subjects read 30 s after `at`, their points 1 s before the read (stage 0: 1 to 2 s old). */
const fresh = (at: Date, a: string, b: string): Script =>
  new Map([
    [addressOf(A), { value: a, sourceAt: new Date(at.getTime() + 29_000), readAt: new Date(at.getTime() + 30_000) }],
    [addressOf(B), { value: b, sourceAt: new Date(at.getTime() + 29_500), readAt: new Date(at.getTime() + 30_500) }],
  ]);

describe("the reading (pure)", () => {
  it("is the last point of perpAllTime's pnlHistory, as Hyperliquid wrote it; never perpDay", () => {
    expect(allTimePnlOf(answer([[1, "0.0"], [1_796_297_887_955, "669296.594952"]]))).toEqual({ value: "669296.594952", sourceAt: new Date(1_796_297_887_955) });
  });

  it.each([
    ["not JSON", "{"],
    ["no perpAllTime window", JSON.stringify([["perpDay", { pnlHistory: [[1, "1.0"]] }]])],
    ["an empty history", answer([])],
    ["a number instead of text", JSON.stringify([["perpAllTime", { pnlHistory: [[1, 5]] }]])],
    ["an exponent", answer([[1, "1e5"]])],
    ["no time", answer([[0, "1.0"]])],
  ])("is nothing for %s", (_what, raw) => {
    expect(allTimePnlOf(raw)).toBeNull();
  });

  it("changes and compares in exact decimals", () => {
    expect(decimalChange("669296.594952", "670000.1")).toBe("703.505048");
    expect(decimalChange("100", "-20.25")).toBe("-120.25");
    expect(decimalChange("0.0", "0")).toBe("0");
    expect(decimalChange("0.1", "0.3")).toBe("0.2");
    expect(decimalCompare("10.10", "10.1")).toBe(0);
    expect(decimalCompare("-0.000001", "0")).toBe(-1);
    expect(() => decimalChange("1e5", "1")).toThrow(RangeError);
  });

  it("decides from stored values: A ahead pays YES, a tie pays NO, a threshold needs more than it; incomplete or unknown rules decide nothing", () => {
    const rows = (a: [string, string], b?: [string, string]) => [
      { subject: A, observation: "start", value: a[0], sourceAt: START }, { subject: A, observation: "end", value: a[1], sourceAt: END },
      ...(b ? [{ subject: B, observation: "start", value: b[0], sourceAt: START }, { subject: B, observation: "end", value: b[1], sourceAt: END }] : []),
    ];
    expect(decisionOf(RULES, [A, B], rows(["100", "250.5"], ["-20", "40"]))).toEqual({
      side: "yes",
      values: [{ subject: A, start: "100", end: "250.5", change: "150.5" }, { subject: B, start: "-20", end: "40", change: "60" }],
    });
    expect(decisionOf(RULES, [A, B], rows(["0", "10.10"], ["5", "15.1"]))?.side).toBe("no");
    expect(decisionOf(RULES, [A, B], rows(["0", "10"], ["0", "11"]))?.side).toBe("no");
    const upRules = { ...RULES, comparator: "gt_threshold", threshold: "0" };
    expect(decisionOf(upRules, [A], rows(["50", "50.0"]))?.side).toBe("no");
    expect(decisionOf(upRules, [A], rows(["50", "50.000001"]))?.side).toBe("yes");
    expect(decisionOf(RULES, [A, B], rows(["0", "10"]))).toBeNull();
    expect(decisionOf({ ...RULES, version: 2 }, [A, B], rows(["0", "10"], ["0", "1"]))).toBeNull();
    expect(decisionOf({ ...RULES, window: "perpDay" }, [A, B], rows(["0", "10"], ["0", "1"]))).toBeNull();
  });

  it("decides nothing when an end was measured at or before its own start (no window, no change)", () => {
    const at = (subject: string, observation: string, value: string, sourceAt: Date) => ({ subject, observation, value, sourceAt });
    const pair = (endOfB: Date) => [at(A, "start", "0", START), at(A, "end", "10", END), at(B, "start", "0", START), at(B, "end", "1", endOfB)];
    expect(decisionOf(RULES, [A, B], pair(END))?.side).toBe("yes");
    expect(decisionOf(RULES, [A, B], pair(START))).toBeNull();
    expect(decisionOf(RULES, [A, B], pair(new Date(START.getTime() - 1)))).toBeNull();
  });
});

describe("taking a reading", () => {
  it("stores both subjects' start together, exactly as written, with the raw answer and its hash, and moves the market to observing", async () => {
    const id = await market();
    const asked: string[] = [];
    expect(await takeReadings(id, "start", new Date(START.getTime() - 1_000), scripted(fresh(START, "1", "2"), asked))).toBe("not_due");
    expect(asked).toEqual([]);
    const at = new Date(START.getTime() + 30_000);
    expect(await takeReadings(id, "start", at, scripted(fresh(START, "669296.594952", "-1234.5"), asked))).toBe("stored");
    const rows = await evidence(id);
    expect(rows.map((row) => [row.subject, row.observation, row.value])).toEqual([[A, "start", "669296.594952"], [B, "start", "-1234.5"]]);
    expect(rows[0]!.sha256).toBe(createHash("sha256").update(rows[0]!.rawText!).digest("hex"));
    expect(allTimePnlOf(rows[0]!.rawText!)?.value).toBe("669296.594952");
    expect(await status(id)).toBe("observing");
  });

  it("never replaces a stored reading and never reads again for it", async () => {
    const id = await market();
    const at = new Date(START.getTime() + 30_000);
    await takeReadings(id, "start", at, scripted(fresh(START, "10", "20"), []));
    const asked: string[] = [];
    expect(await takeReadings(id, "start", new Date(at.getTime() + 60_000), scripted(fresh(START, "11", "21"), asked))).toBe("already");
    expect(asked).toEqual([]);
    expect((await evidence(id)).map((row) => row.value)).toEqual(["10", "20"]);
  });

  it("stores nothing when one subject cannot be read, a point is stale or before its time, or the two are more than a minute apart", async () => {
    const id = await market();
    const at = new Date(START.getTime() + 30_000);
    const down = fresh(START, "10", "20");
    down.set(addressOf(B), "down");
    expect(await takeReadings(id, "start", at, scripted(down, []))).toBe("incomplete");
    const stale = fresh(START, "10", "20");
    stale.set(addressOf(A), { value: "10", sourceAt: new Date(START.getTime() + 1_000), readAt: new Date(START.getTime() + 1_000 + 2 * 60_000 + 1) });
    expect(await takeReadings(id, "start", at, scripted(stale, []))).toBe("incomplete");
    const early = fresh(START, "10", "20");
    early.set(addressOf(A), { value: "10", sourceAt: new Date(START.getTime() - 1), readAt: new Date(START.getTime() + 30_000) });
    expect(await takeReadings(id, "start", at, scripted(early, []))).toBe("incomplete");
    const apart = fresh(START, "10", "20");
    apart.set(addressOf(B), { value: "20", sourceAt: new Date(START.getTime() + 29_000 + 60_001), readAt: new Date(START.getTime() + 29_500 + 60_001) });
    expect(await takeReadings(id, "start", at, scripted(apart, []))).toBe("incomplete");
    // A point stamped more than 30 s after PNL's own read (a clock ahead) would pass any freshness check: refused.
    const ahead = fresh(START, "10", "20");
    ahead.set(addressOf(A), { value: "10", sourceAt: new Date(START.getTime() + 30_000 + 30_001), readAt: new Date(START.getTime() + 30_000) });
    expect(await takeReadings(id, "start", at, scripted(ahead, []))).toBe("incomplete");
    // Two clocks a few seconds apart are normal: 5 s ahead still counts (on another market).
    const slightlyAhead = fresh(START, "10", "20");
    slightlyAhead.set(addressOf(A), { value: "10", sourceAt: new Date(START.getTime() + 30_000 + 5_000), readAt: new Date(START.getTime() + 30_000) });
    slightlyAhead.set(addressOf(B), { value: "20", sourceAt: new Date(START.getTime() + 30_000 + 4_000), readAt: new Date(START.getTime() + 30_000) });
    expect(await takeReadings(await market(), "start", at, scripted(slightlyAhead, []))).toBe("stored");
    expect(await evidence(id)).toEqual([]);
    expect(await status(id)).toBe("closed");
  });

  it("takes no reading past the frozen grace (the market waits for void), and no end without its start", async () => {
    const id = await market();
    const asked: string[] = [];
    expect(await takeReadings(id, "start", new Date(START.getTime() + 120 * 60_000 + 1), scripted(fresh(START, "1", "2"), asked))).toBe("late");
    expect(await takeReadings(id, "end", new Date(END.getTime() + 30_000), scripted(fresh(END, "1", "2"), asked))).toBe("incomplete");
    expect(asked).toEqual([]);
    expect(await evidence(id)).toEqual([]);
  });

  it("never takes a start reading at or past the end reading's time: a late start shortens a window, never empties it", async () => {
    // A 15-minute round: the grace (120 min) would allow a start 30 minutes late, after the round ended.
    const round = await market({ observesAt: new Date(START.getTime() + 15 * 60_000) });
    const asked: string[] = [];
    const lateStart = new Date(START.getTime() + 30 * 60_000);
    expect(await takeReadings(round, "start", lateStart, scripted(fresh(new Date(lateStart.getTime() - 30_000), "1", "2"), asked))).toBe("late");
    expect(await takeReadings(round, "start", new Date(START.getTime() + 14 * 60_000 + 30_000), scripted(fresh(START, "1", "2"), asked))).toBe("late");
    expect(asked).toEqual([]);
    // 13 minutes late is still inside the round: stored, and the window it measures is shown by its own time.
    const inside = new Date(START.getTime() + 13 * 60_000);
    expect(await takeReadings(round, "start", inside, scripted(fresh(new Date(inside.getTime() - 30_000), "1", "2"), asked))).toBe("stored");
  });

  it("the end reading moves the market to awaiting verification, and the stored pair decides it", async () => {
    const id = await market();
    await takeReadings(id, "start", new Date(START.getTime() + 30_000), scripted(fresh(START, "100", "-20"), []));
    expect(await takeReadings(id, "end", new Date(END.getTime() + 30_000), scripted(fresh(END, "250.5", "40"), []))).toBe("stored");
    expect(await status(id)).toBe("awaiting_verification");
    expect(decisionOf(RULES, [A, B], await evidence(id))?.side).toBe("yes");
  });
});

describe("the worker's pass", () => {
  it("reads the markets whose reading is due and not late, at most `take` a tick; leaves the rest", async () => {
    const now = new Date(START.getTime() + 30_000);
    const due = await market();
    const observing = await market({ status: "observing", measureFrom: new Date(START.getTime() - 24 * 3_600_000), observesAt: START });
    for (const subject of [A, B]) {
      await fake.client.predictEvidence.create({ data: { marketId: observing, subject, observation: "start", role: "start", sourceAt: new Date(START.getTime() - 24 * 3_600_000), readAt: new Date(START.getTime() - 24 * 3_600_000), value: "0", sha256: "0".repeat(64) } });
    }
    const late = await market({ measureFrom: new Date(START.getTime() - 3 * 3_600_000) });
    const notDue = await market({ measureFrom: new Date(START.getTime() + 3_600_000) });
    const asked: string[] = [];
    // Every address answers fresh at `now`.
    const script: Script = new Map([[addressOf(A), { value: "5", sourceAt: new Date(now.getTime() - 1_000), readAt: now }], [addressOf(B), { value: "6", sourceAt: new Date(now.getTime() - 1_000), readAt: now }]]);
    expect(await takeDueReadings(now, Number.POSITIVE_INFINITY, 4, scripted(script, asked))).toBe(2);
    expect([await status(due), await status(observing), await status(late), await status(notDue)]).toEqual(["observing", "awaiting_verification", "closed", "closed"]);
    expect(asked).toHaveLength(4);
  });

  it("turns: markets that keep failing their read cannot hold a fifth back (the next tick asks the never-asked one first)", async () => {
    const now = new Date(START.getTime() + 30_000);
    const ids: string[] = [];
    for (let k = 1; k <= 5; k += 1) ids.push(await market({ measureFrom: new Date(START.getTime() + k * 1_000) }));
    const down: Script = new Map([[addressOf(A), "down"], [addressOf(B), "down"]]);
    expect(await takeDueReadings(now, Number.POSITIVE_INFINITY, 4, scripted(down, []))).toBe(0);
    // Every read answers now: the never-asked fifth goes first, then the three asked longest ago.
    expect(await takeDueReadings(now, Number.POSITIVE_INFINITY, 4, scripted(fresh(START, "1", "2"), []))).toBe(4);
    expect(await Promise.all(ids.map(status))).toEqual(["observing", "observing", "observing", "closed", "observing"]);
  });
});

describe("interim readings (what a visitor watches during the contest)", () => {
  /** An observing market whose start was read at START, both subjects. */
  async function observing(round: boolean): Promise<string> {
    const id = await market({ status: "observing", round, observesAt: new Date(START.getTime() + (round ? 15 : 24 * 60) * 60_000) });
    await takeReadings(id, "start", new Date(START.getTime() + 30_000), scripted(fresh(START, "100", "-20"), []));
    await fake.client.predictMarket.update({ where: { id }, data: { status: "observing" } });
    return id;
  }
  /** Both subjects answer fresh at `now`. */
  const at = (now: Date, a: string, b: string): Script =>
    new Map([[addressOf(A), { value: a, sourceAt: new Date(now.getTime() - 1_000), readAt: now }], [addressOf(B), { value: b, sourceAt: new Date(now.getTime() - 1_500), readAt: now }]]);

  it("reads a round every 2 minutes and a 24-hour market every 15, stored provisional under their own minute", async () => {
    const round = await observing(true);
    const day = await observing(false);
    const t1 = new Date(START.getTime() + 60_000);
    const asked: string[] = [];
    expect(await takeInterimReadings(t1, Number.POSITIVE_INFINITY, scripted(at(t1, "1", "2"), asked))).toBe(0);
    expect(asked).toHaveLength(0);
    const t3 = new Date(START.getTime() + 3 * 60_000);
    expect(await takeInterimReadings(t3, Number.POSITIVE_INFINITY, scripted(at(t3, "130", "-25"), []))).toBe(1);
    const rows = (await evidence(round)).filter((row) => row.role === "interim");
    expect(rows.map((row) => [row.subject, row.observation, row.value])).toEqual([[A, interimObservationOf(t3), "130"], [B, interimObservationOf(t3), "-25"]]);
    expect((await evidence(day)).some((row) => row.role === "interim")).toBe(false);
    const t16 = new Date(START.getTime() + 16 * 60_000);
    // The round is past its end gap (it ends at 15 min): only the 24-hour market is read.
    expect(await takeInterimReadings(t16, Number.POSITIVE_INFINITY, scripted(at(t16, "1", "2"), []))).toBe(1);
    expect((await evidence(day)).filter((row) => row.role === "interim")).toHaveLength(2);
    expect(await status(round)).toBe("observing");
  });

  it("stores nothing for a read that fails, is stale or puts the two subjects a minute apart; never touches the decision", async () => {
    const id = await observing(true);
    const t = new Date(START.getTime() + 5 * 60_000);
    const down: Script = new Map<string, Script extends Map<string, infer V> ? V : never>([[addressOf(A), "down"], [addressOf(B), { value: "1", sourceAt: t, readAt: t }]]);
    expect(await takeInterimReadings(t, Number.POSITIVE_INFINITY, scripted(down, []))).toBe(0);
    const stale: Script = new Map([[addressOf(A), { value: "1", sourceAt: new Date(t.getTime() - 3 * 60_000), readAt: t }], [addressOf(B), { value: "2", sourceAt: t, readAt: t }]]);
    expect(await takeInterimReadings(t, Number.POSITIVE_INFINITY, scripted(stale, []))).toBe(0);
    expect((await evidence(id)).filter((row) => row.role === "interim")).toHaveLength(0);
    await takeInterimReadings(t, Number.POSITIVE_INFINITY, scripted(at(t, "9999", "-9999"), []));
    // The end reading decides; an interim figure that would say otherwise is never read by the decision.
    expect(await takeReadings(id, "end", new Date(START.getTime() + 15 * 60_000 + 30_000), scripted(fresh(new Date(START.getTime() + 15 * 60_000), "50", "40"), []))).toBe("stored");
    expect(decisionOf(RULES, [A, B], await evidence(id))?.side).toBe("no");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// TRADER VS A COIN (versus_asset): the trader's account return against the coin's price return, same timestamps
// ---------------------------------------------------------------------------------------------------------------

const BTC = "px:BTC" as const;
const VS_RULES = {
  version: 1,
  source: "hyperliquid.portfolio",
  window: "allTime",
  measure: "return",
  comparator: "return_gt_asset",
  threshold: null,
  priceSource: "hyperliquid.oracle",
  tie: "no",
  windowMinutes: 1440,
  lateReadingMinutes: 120,
  unit: "return",
  sentence: "s",
};

/** A `portfolio` answer with the whole-account window: PnL and account value written at the same moments, and decoy
 *  perps-only figures that must never be read for this market. */
const accountAnswer = (pnl: [number, string][], equity: [number, string][]) =>
  JSON.stringify([
    ["day", { accountValueHistory: [[1, "10.0"]], pnlHistory: [[1, "5.0"]], vlm: "1.0" }],
    ["allTime", { accountValueHistory: equity, pnlHistory: pnl, vlm: "1.0" }],
    ["perpAllTime", { accountValueHistory: [[1, "-1.0"]], pnlHistory: [[1, "-777777.0"]], vlm: "1.0" }],
  ]);

/** A `metaAndAssetCtxs` answer: the universe and its contexts, matched by position. */
const pricesAnswer = (prices: Record<string, string | number>) =>
  JSON.stringify([
    { universe: Object.keys(prices).map((name) => ({ name, szDecimals: 5 })) },
    Object.values(prices).map((oraclePx) => ({ oraclePx, markPx: "1.0", funding: "0.0" })),
  ]);

describe("trader vs a coin: the reading and the decision (pure)", () => {
  it("reads the whole account's PnL and account value, never the perps-only window", () => {
    const raw = accountAnswer([[1, "0.0"], [1_796_297_887_955, "1200.5"]], [[1, "0.0"], [1_796_297_887_955, "80000.25"]]);
    expect(lastPointOf(raw, "allTime", "pnlHistory")).toEqual({ value: "1200.5", sourceAt: new Date(1_796_297_887_955) });
    expect(lastPointOf(raw, "allTime", "accountValueHistory")).toEqual({ value: "80000.25", sourceAt: new Date(1_796_297_887_955) });
    expect(lastPointOf(raw, "perpAllTime", "pnlHistory")?.value).toBe("-777777.0");
  });

  it("reads a coin's oracle price by its place in the universe, and keeps only that coin's entry", () => {
    const raw = pricesAnswer({ SOL: "137.2", BTC: "43000.5", ETH: "2200.0" });
    const btc = oraclePriceOf(raw, "BTC");
    expect(btc?.value).toBe("43000.5");
    expect(JSON.parse(btc!.entry)).toEqual({ name: "BTC", oraclePx: "43000.5", markPx: "1.0", funding: "0.0" });
    expect(oraclePriceOf(raw, "SOL")?.value).toBe("137.2");
  });

  it.each([
    ["not JSON", "{"],
    ["no contexts", JSON.stringify([{ universe: [{ name: "BTC" }] }])],
    ["the coin missing", pricesAnswer({ SOL: "137.2" })],
    ["a number instead of text", pricesAnswer({ BTC: 43000 })],
    ["a zero price", pricesAnswer({ BTC: "0.0" })],
    ["a negative price", pricesAnswer({ BTC: "-1.0" })],
    ["an exponent", pricesAnswer({ BTC: "4.3e4" })],
  ])("has no price for %s", (_what, raw) => {
    expect(oraclePriceOf(raw, "BTC")).toBeNull();
  });

  it("writes a fraction exactly, rounded toward zero", () => {
    expect(fractionText(-2n, 100n)).toBe("-0.02");
    expect(fractionText(1n, 3n)).toBe("0.33333333");
    expect(fractionText(-1n, 3n)).toBe("-0.33333333");
    expect(fractionText(0n, 7n)).toBe("0");
    expect(fractionText(5n, 1n)).toBe("5");
    expect(() => fractionText(1n, 0n)).toThrow(RangeError);
  });

  /** The six rows a decision reads: the trader's PnL and account value, the coin's price, at the start and the end. */
  const rows = (p: [string, string], e: [string, string], x: [string, string], endAt = END) => [
    { subject: A, observation: "start", value: p[0], sourceAt: START, sha256: "a0" },
    { subject: A, observation: equityObservationOf("start"), value: e[0], sourceAt: START, sha256: "a0" },
    { subject: BTC, observation: "start", value: x[0], sourceAt: START, sha256: "x0" },
    { subject: A, observation: "end", value: p[1], sourceAt: endAt, sha256: "a1" },
    { subject: A, observation: equityObservationOf("end"), value: e[1], sourceAt: endAt, sha256: "a1" },
    { subject: BTC, observation: "end", value: x[1], sourceAt: endAt, sha256: "x1" },
  ];

  it("decides nothing when a reading's PnL and account value came from two answers", () => {
    const full = rows(["0", "100"], ["10000", "10100"], ["100", "99"]);
    expect(decisionOf(VS_RULES, [A, BTC], full)?.side).toBe("yes");
    const other = (index: number, change: Record<string, unknown>) => full.map((row, i) => (i === index ? { ...row, ...change } : row));
    expect(decisionOf(VS_RULES, [A, BTC], other(1, { sha256: "older" }))).toBeNull();
    expect(decisionOf(VS_RULES, [A, BTC], other(4, { sha256: "older" }))).toBeNull();
    expect(decisionOf(VS_RULES, [A, BTC], other(1, { sourceAt: new Date(START.getTime() + 1_000) }))).toBeNull();
    expect(decisionOf(VS_RULES, [A, BTC], full.map(({ sha256: _sha, ...row }) => row))).toBeNull();
  });

  it("a trader vs coin reading is complete only with the account value from the same answer (F2)", () => {
    const at = (observation: string, subject: typeof A | typeof B | typeof BTC, sha256: string) => ({ subject, observation, sha256 });
    const whole = [at("start", A, "a0"), at(equityObservationOf("start"), A, "a0"), at("start", BTC, "x0")];
    expect(readingComplete([A, BTC], whole, "start")).toBe(true);
    expect(readingComplete([A, BTC], whole.filter((row) => row.observation !== equityObservationOf("start")), "start")).toBe(false);
    expect(readingComplete([A, BTC], [at("start", A, "old"), ...whole.slice(1)], "start")).toBe(false);
    expect(readingComplete([A, BTC], whole.filter((row) => row.subject !== BTC), "start")).toBe(false);
    // Two traders need no account value.
    expect(readingComplete([A, B], [at("start", A, "a0"), at("start", B, "b0")], "start")).toBe(true);
    expect(completeObservationsOf("end")).toEqual(["start", "end", equityObservationOf("start"), equityObservationOf("end")]);
  });

  it("a trader losing 2% beats BTC losing 7% (YES), with both returns written out", () => {
    expect(decisionOf(VS_RULES, [A, BTC], rows(["50000", "48400"], ["80000", "78400"], ["43000", "39990"]))).toEqual({
      side: "yes",
      values: [
        { subject: A, start: "50000", end: "48400", change: "-1600", return: "-0.02" },
        { subject: BTC, start: "43000", end: "39990", change: "-3010", return: "-0.07" },
      ],
    });
  });

  it("a deposit is never profit: the money moved is taken out of the PnL's base", () => {
    // PnL +1,000 while the account went 100,000 -> 151,000: 50,000 was sent in. Return 2*1000 / (100000 + 151000 - 1000)
    // = 0.8 %, under the coin's 1 %: NO. Counted as account growth it would read +51 %.
    const decided = decisionOf(VS_RULES, [A, BTC], rows(["0", "1000"], ["100000", "151000"], ["100", "101"]));
    expect(decided?.side).toBe("no");
    expect(decided?.values[0]?.return).toBe("0.008");
    expect(decided?.values[1]?.return).toBe("0.01");
  });

  it("a tie pays NO; so does an account that held no money over the window (and it shows no return)", () => {
    // +7 % each: the trader 2 * 7,000 / (100,000 + 107,000 - 7,000) = 0.07, the coin 7 / 100 = 0.07.
    expect(decisionOf(VS_RULES, [A, BTC], rows(["0", "7000"], ["100000", "107000"], ["100", "107"]))?.side).toBe("no");
    const empty = decisionOf(VS_RULES, [A, BTC], rows(["5", "5"], ["0", "0"], ["100", "90"]));
    expect(empty?.side).toBe("no");
    expect(empty?.values[0]?.return).toBeUndefined();
    expect(empty?.values[1]?.return).toBe("-0.1");
  });

  it("a gain beats a coin that fell, a loss loses to a coin that rose", () => {
    expect(decisionOf(VS_RULES, [A, BTC], rows(["0", "100"], ["10000", "10100"], ["100", "99"]))?.side).toBe("yes");
    expect(decisionOf(VS_RULES, [A, BTC], rows(["0", "-100"], ["10000", "9900"], ["100", "101"]))?.side).toBe("no");
  });

  it("decides nothing without every row, for other rules, for subjects out of order, or for an end at or before its start", () => {
    const full = rows(["0", "100"], ["10000", "10100"], ["100", "99"]);
    for (const missing of [0, 1, 2, 3, 4, 5]) expect(decisionOf(VS_RULES, [A, BTC], full.filter((_row, index) => index !== missing))).toBeNull();
    expect(decisionOf({ ...VS_RULES, window: "perpAllTime" }, [A, BTC], full)).toBeNull();
    expect(decisionOf({ ...VS_RULES, measure: "change" }, [A, BTC], full)).toBeNull();
    expect(decisionOf({ ...VS_RULES, priceSource: "pyth" }, [A, BTC], full)).toBeNull();
    expect(decisionOf({ ...VS_RULES, version: 2 }, [A, BTC], full)).toBeNull();
    expect(decisionOf(VS_RULES, [BTC, A], full)).toBeNull();
    expect(decisionOf(VS_RULES, [A, B], full)).toBeNull();
    expect(decisionOf(VS_RULES, [A, BTC], rows(["0", "100"], ["10000", "10100"], ["100", "99"], START))).toBeNull();
    expect(decisionOf(VS_RULES, [A, BTC], rows(["0", "100"], ["10000", "10100"], ["0", "99"]))).toBeNull();
    // A head-to-head rule never decides a market that holds a coin.
    expect(decisionOf(RULES, [A, BTC], full)).toBeNull();
  });

  it("the settle reads the equity rows too", () => {
    expect([...DECISION_OBSERVATIONS]).toEqual(["start", "end", "start:equity", "end:equity"]);
  });
});

describe("trader vs a coin: taking a reading", () => {
  async function vsMarket(over: { status?: string; round?: boolean } = {}): Promise<string> {
    const n = nextMarket++;
    const row = await fake.client.predictMarket.create({
      data: {
        slug: `v-${n}`, category: "perps", template: "versus_asset", question: "q", yesLabel: "Yes", noLabel: "No",
        subjects: [{ kind: "trader", key: A, name: "Alpha" }, { kind: "asset", key: BTC, name: "BTC" }], rules: VS_RULES, beneficiaries: [A], status: over.status ?? "closed",
        opensAt: new Date(START.getTime() - 6 * 3_600_000), closesAt: START, measureFrom: START, observesAt: END, resolvesAfter: END,
        engineMarketId: BigInt(n), marketAddress: Keypair.generate().publicKey.toBase58(), authority: "auth", seedMicro: 200_000_000n, initialPriceBps: 5_000, createdBy: "op", round: over.round ?? false,
      },
    });
    return row.id;
  }
  type Account = { pnl: string; equity: string; sourceAt: Date; equityAt?: Date; readAt: Date } | "down";
  const account = (entry: Account, asked: string[]) => async (address: string) => {
    asked.push(address);
    if (entry === "down") return { ok: false as const, reason: "http_503" };
    return { ok: true as const, rawText: accountAnswer([[1, "0.0"], [entry.sourceAt.getTime(), entry.pnl]], [[1, "0.0"], [(entry.equityAt ?? entry.sourceAt).getTime(), entry.equity]]), readAt: entry.readAt };
  };
  const prices = (btc: string | null, readAt: Date, asked: string[]) => async () => {
    asked.push("prices");
    return btc === null ? { ok: false as const, reason: "http_429" } : { ok: true as const, rawText: pricesAnswer({ SOL: "137.2", BTC: btc }), readAt };
  };
  const freshAccount = (at: Date, pnl: string, equity: string): Account => ({ pnl, equity, sourceAt: new Date(at.getTime() + 29_000), readAt: new Date(at.getTime() + 30_000) });

  it("stores the trader's PnL, its account value from the same answer, and the coin's price, all at once", async () => {
    const id = await vsMarket();
    const asked: string[] = [];
    const at = new Date(START.getTime() + 30_000);
    expect(await takeReadings(id, "start", at, account(freshAccount(START, "50000", "80000"), asked), prices("43000.5", at, asked))).toBe("stored");
    expect(asked.sort()).toEqual([addressOf(A), "prices"]);
    const stored = await evidence(id);
    expect(stored.map((row) => [row.subject, row.observation, row.role, row.value])).toEqual([
      [A, "start:equity", "equity", "80000"],
      [A, "start", "start", "50000"],
      [BTC, "start", "start", "43000.5"],
    ]);
    const equity = stored.find((row) => row.observation === "start:equity")!;
    const pnl = stored.find((row) => row.subject === A && row.observation === "start")!;
    // The account value shares the PnL's answer: one raw text, one fingerprint.
    expect(equity.rawText).toBeNull();
    expect(equity.sha256).toBe(pnl.sha256);
    expect(pnl.sha256).toBe(createHash("sha256").update(pnl.rawText!).digest("hex"));
    const coin = stored.find((row) => row.subject === BTC)!;
    expect(JSON.parse(coin.rawText!)).toMatchObject({ name: "BTC", oraclePx: "43000.5" });
    expect(coin.sha256).toBe(createHash("sha256").update(coin.rawText!).digest("hex"));
    expect(coin.sourceAt.toISOString()).toBe(at.toISOString());
    expect(await status(id)).toBe("observing");
  });

  /* The hub's list: a card draws its race from the readings the list carries, so a running market carries them
     (the trader's account value on its PnL, the coin beside it) and a settled one does not. */
  it("the hub's list carries a running market's readings for its card's race, and a settled market's none", async () => {
    const id = await vsMarket();
    const at = new Date(START.getTime() + 30_000);
    expect(await takeReadings(id, "start", at, account(freshAccount(START, "50000", "80000"), []), prices("43000.5", at, []))).toBe("stored");
    const running = (await listMarkets()).find((one) => one.id === id)!;
    expect(running.status).toBe("observing");
    expect(running.readings.map((one) => [one.subject, one.role, one.value, one.equity ?? null])).toEqual([
      [A, "start", "50000", "80000"],
      [BTC, "start", "43000.5", null],
    ]);
    await fake.client.predictMarket.update({ where: { id }, data: { status: "resolved" } });
    expect((await listMarkets()).find((one) => one.id === id)!.readings).toEqual([]);
  });

  it("stores nothing when the prices are down, the coin has no price, the account value is from another moment, or the two reads are a minute apart", async () => {
    const id = await vsMarket();
    const at = new Date(START.getTime() + 30_000);
    expect(await takeReadings(id, "start", at, account(freshAccount(START, "1", "2"), []), prices(null, at, []))).toBe("incomplete");
    expect(await takeReadings(id, "start", at, account(freshAccount(START, "1", "2"), []), prices("0.0", at, []))).toBe("incomplete");
    expect(await takeReadings(id, "start", at, account("down", []), prices("43000", at, []))).toBe("incomplete");
    const otherMoment = { ...freshAccount(START, "1", "2") as Exclude<Account, "down">, equityAt: new Date(START.getTime() + 20_000) };
    expect(await takeReadings(id, "start", at, account(otherMoment, []), prices("43000", at, []))).toBe("incomplete");
    expect(await takeReadings(id, "start", at, account(freshAccount(START, "1", "2"), []), prices("43000", new Date(at.getTime() + 61_000), []))).toBe("incomplete");
    expect(await evidence(id)).toEqual([]);
    expect(await status(id)).toBe("closed");
  });

  it("the end reading moves the market on, and the settle's rows decide it from storage alone", async () => {
    const id = await vsMarket();
    const startAt = new Date(START.getTime() + 30_000);
    await takeReadings(id, "start", startAt, account(freshAccount(START, "50000", "80000"), []), prices("43000", startAt, []));
    const endAt = new Date(END.getTime() + 30_000);
    expect(await takeReadings(id, "end", endAt, account(freshAccount(END, "48400", "78400"), []), prices("39990", endAt, []))).toBe("stored");
    expect(await status(id)).toBe("awaiting_verification");
    const settleRows = await fake.client.predictEvidence.findMany({ where: { marketId: id, observation: { in: [...DECISION_OBSERVATIONS] } } });
    expect(settleRows).toHaveLength(6);
    expect(decisionOf(VS_RULES, [A, BTC], settleRows)).toMatchObject({ side: "yes", values: [{ return: "-0.02" }, { return: "-0.07" }] });
  });

  it("interim readings carry all three figures under their own minute, provisional", async () => {
    const id = await vsMarket();
    const startAt = new Date(START.getTime() + 30_000);
    await takeReadings(id, "start", startAt, account(freshAccount(START, "50000", "80000"), []), prices("43000", startAt, []));
    const t = new Date(START.getTime() + 16 * 60_000);
    const live = { pnl: "50500", equity: "80500", sourceAt: new Date(t.getTime() - 1_000), readAt: t };
    expect(await takeInterimReadings(t, Number.POSITIVE_INFINITY, account(live, []), prices("42000", t, []))).toBe(1);
    const interim = (await evidence(id)).filter((row) => row.observation.startsWith("interim:"));
    expect(interim.map((row) => [row.subject, row.observation, row.value]).sort()).toEqual(
      [
        [A, interimObservationOf(t), "50500"],
        [A, equityObservationOf(interimObservationOf(t)), "80500"],
        [BTC, interimObservationOf(t), "42000"],
      ].sort(),
    );
  });
});

describe("the read itself", () => {
  it("asks for the prices on the same fixed host, the same way", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(pricesAnswer({ BTC: "43000.5" }), { status: 200 });
    });
    try {
      const read = await readPrices();
      expect(read.ok && oraclePriceOf(read.rawText, "BTC")?.value).toBe("43000.5");
      expect(calls[0]).toMatchObject({ url: "https://api.hyperliquid.xyz/info", init: { method: "POST", redirect: "error", body: JSON.stringify({ type: "metaAndAssetCtxs" }) } });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("asks the fixed host, never follows a redirect, refuses an answer that is not 200 or is too large", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let reply: () => Response = () => new Response(answer([[1, "1.0"]]), { status: 200 });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return reply();
    });
    try {
      const ok = await readPortfolio("0xabc");
      expect(ok.ok && allTimePnlOf(ok.rawText)?.value).toBe("1.0");
      expect(calls[0]).toMatchObject({ url: "https://api.hyperliquid.xyz/info", init: { method: "POST", redirect: "error", body: JSON.stringify({ type: "portfolio", user: "0xabc" }) } });
      reply = () => new Response("busy", { status: 429 });
      expect(await readPortfolio("0xabc")).toEqual({ ok: false, reason: "http_429" });
      reply = () => new Response("x".repeat(600 * 1024), { status: 200 });
      expect(await readPortfolio("0xabc")).toEqual({ ok: false, reason: "too_large" });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
