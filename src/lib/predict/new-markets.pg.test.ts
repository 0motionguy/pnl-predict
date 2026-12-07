import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { deriveMarketPda } from "@pm-amm/sdk";
import { Keypair } from "@solana/web3.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "@/generated/prisma/client";
import liquidation from "@/lib/perps/__fixtures__/hl-liquidation-fills.json";

import candles from "./__fixtures__/hl-btc-candles-5m.json";

/**
 * THE NEW MARKET TYPES ON A REAL POSTGRES (PGlite) WITH A SCRIPTED HYPERLIQUID (recorded answers, never asked live here):
 * a field's options share ONE reading (read once, stored row for row in every option, given on to an option that lacks
 * it, never to an option of another field), so at most one option wins; a liquidation market reads the account at the
 * start and every fill of the window a minute after it ends; a price_touch market reads the oracle price at the start and
 * the window's five-minute candles at the end. The operator drafts each type with its frozen words and starting chance,
 * keeps a group on one field and one set of times, and refuses to settle an option whose group disagrees.
 */

vi.mock("server-only", () => ({}));

const fake = vi.hoisted(() => ({ client: null as unknown as PrismaClient, authority: null as unknown as import("@solana/web3.js").Keypair }));
vi.mock("@/lib/db", () => ({ db: () => fake.client }));
vi.mock("@/lib/observability/log", () => ({ log: () => undefined }));
vi.mock("./port/switches", () => ({ predictPartOn: async () => false }));
vi.mock("./port/keys", () => ({ predictKey: (role: string) => (role === "authority" ? fake.authority : null) }));
vi.mock("./engine", async (original) => {
  const actual = await original<typeof import("./engine")>();
  // The chain shows every market unresolved, at its own address, under the test authority.
  return { ...actual, readMarket: async (_connection: unknown, address: unknown) => ({ address, authority: fake.authority.publicKey, resolved: false, winningSide: 0 }) };
});
vi.mock("./wall", async (original) => {
  const actual = await original<typeof import("./wall")>();
  return { ...actual, withDevnet: async <T,>(_purpose: string, call: (connection: never) => Promise<T>) => ({ ok: true, value: await call({} as never) }) };
});

const { decisionOf, DECISION_OBSERVATIONS, FILLS_PER_PAGE, takeInterimReadings, takeReadings } = await import("./result");
const { draftMarket, draftSpec, executePredictOperator, startChanceOf, wordsOf, timesOf } = await import("./operator");
const { PROGRAM } = await import("./engine");
const { marketBySlug } = await import("./markets");

const key = (n: number) => `hl:0x${String(n).repeat(40)}` as const;
const FIELD = [key(1), key(2), key(3), key(4), key(5)];
const START = new Date("2026-12-06T12:00:00.000Z");
const END = new Date(START.getTime() + 24 * 3_600_000);
const NOW = new Date("2026-12-06T09:00:00.000Z");

let pg: PGlite;
let server: PGLiteSocketServer;
let next = 1;

beforeAll(async () => {
  fake.authority = Keypair.generate();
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
  await pg.exec(`DELETE FROM "PredictEvidence"; DELETE FROM "PredictDecision"; DELETE FROM "PredictOperatorAction"; DELETE FROM "PredictMarket"`);
});

type Over = { template?: string; status?: string; subjects?: unknown[]; rules?: Record<string, unknown>; measureFrom?: Date; observesAt?: Date; slug?: string };
async function market(over: Over): Promise<string> {
  const n = next++;
  const measureFrom = over.measureFrom ?? START;
  const observesAt = over.observesAt ?? END;
  const engineMarketId = BigInt(n);
  const row = await fake.client.predictMarket.create({
    data: {
      slug: over.slug ?? `m-${n}`, category: "rankings", template: over.template ?? "field", question: "q", yesLabel: "Yes", noLabel: "No",
      subjects: (over.subjects ?? FIELD.map((subject) => ({ key: subject, name: subject.slice(3, 8) }))) as never, rules: (over.rules ?? {}) as never, beneficiaries: [], status: over.status ?? "closed",
      opensAt: new Date(measureFrom.getTime() - 6 * 3_600_000), closesAt: measureFrom, measureFrom, observesAt, resolvesAfter: observesAt,
      engineMarketId, marketAddress: deriveMarketPda(PROGRAM, engineMarketId).toBase58(), authority: fake.authority.publicKey.toBase58(),
      seedMicro: 200_000_000n, initialPriceBps: 2_000, createdBy: "op",
    },
  });
  return row.id;
}
const rows = (marketId: string) => fake.client.predictEvidence.findMany({ where: { marketId }, orderBy: [{ observation: "asc" }, { subject: "asc" }] });
/** A row as every option of a group must hold it: everything but its own id and market. */
const shape = (list: Awaited<ReturnType<typeof rows>>) => list.map(({ subject, observation, role, sourceAt, readAt, value, sha256, rawText }) => ({ subject, observation, role, sourceAt, readAt, value, sha256, rawText }));
const statusOf = async (id: string) => (await fake.client.predictMarket.findUniqueOrThrow({ where: { id } })).status;

// ---------------------------------------------------------------------------------------------------------------
// a field's group
// ---------------------------------------------------------------------------------------------------------------

const GROUP = { key: "top-5-test", title: "Who earns the most of the top 5?" };
const fieldRules = (pick: string, group: Record<string, unknown> | null = GROUP) => ({ version: 1, source: "hyperliquid.portfolio", window: "perpAllTime", measure: "change", comparator: "pick_gt_field", threshold: null, tie: "no", windowMinutes: 1440, lateReadingMinutes: 120, unit: "USD", sentence: "s", pick, board: null, ...(group === null ? {} : { group }) });

/** A `portfolio` answer with its last all-time point. */
const portfolio = (value: string, at: Date) => JSON.stringify([["perpAllTime", { accountValueHistory: [[1, "0.0"]], pnlHistory: [[1, "0.0"], [at.getTime(), value]], vlm: "1.0" }]]);
/** Every trader read 30 s after `at`, its point a second before; `values` by trader, in FIELD order. */
const scripted = (at: Date, values: readonly string[], asked: string[]) => async (address: string) => {
  asked.push(address);
  const i = FIELD.indexOf(`hl:${address}` as (typeof FIELD)[number]);
  return { ok: true as const, rawText: portfolio(values[i]!, new Date(at.getTime() + 29_000)), readAt: new Date(at.getTime() + 30_000) };
};
const noPrices = async () => ({ ok: false as const, reason: "not asked" });
const noInfo = async () => ({ ok: false as const, reason: "not asked" });

describe("a field's options share one reading", () => {
  it("reads the field once, stores the same rows in every option, and settles at most one option YES", async () => {
    const options = [await market({ rules: fieldRules(FIELD[0]!) }), await market({ rules: fieldRules(FIELD[1]!) }), await market({ rules: fieldRules(FIELD[2]!) })];
    // An option of the same group drafted with another field order: never given these readings.
    const stray = await market({ rules: fieldRules(FIELD[3]!), subjects: [...FIELD].reverse().map((subject) => ({ key: subject, name: "x" })) });
    const asked: string[] = [];
    const startAt = new Date(START.getTime() + 30_000);
    expect(await takeReadings(options[0]!, "start", startAt, scripted(START, ["1000", "1000", "1000", "1000", "1000"], asked), noPrices, noInfo)).toBe("stored");
    expect(asked).toHaveLength(5);
    const first = shape(await rows(options[0]!));
    expect(first).toHaveLength(5);
    for (const option of options) expect(shape(await rows(option))).toEqual(first);
    expect(await rows(stray)).toEqual([]);
    expect(await Promise.all(options.map(statusOf))).toEqual(["observing", "observing", "observing"]);
    // Another option asks: it holds the reading already; nothing is read again.
    expect(await takeReadings(options[2]!, "start", startAt, scripted(START, ["9", "9", "9", "9", "9"], asked), noPrices, noInfo)).toBe("already");
    expect(asked).toHaveLength(5);

    const endAt = new Date(END.getTime() + 30_000);
    expect(await takeReadings(options[1]!, "end", endAt, scripted(END, ["1100", "1500", "1200", "950", "1000"], asked), noPrices, noInfo)).toBe("stored");
    expect(asked).toHaveLength(10);
    expect(await Promise.all(options.map(statusOf))).toEqual(["awaiting_verification", "awaiting_verification", "awaiting_verification"]);
    const sides = await Promise.all(
      options.map(async (option) => {
        const row = await fake.client.predictMarket.findUniqueOrThrow({ where: { id: option } });
        return decisionOf(row.rules, FIELD, await rows(option))?.side;
      }),
    );
    expect(sides).toEqual(["no", "yes", "no"]);
  });

  it("gives an option that lacks the reading the group's own rows, without reading again", async () => {
    const options = [await market({ rules: fieldRules(FIELD[0]!) }), await market({ rules: fieldRules(FIELD[1]!) })];
    const asked: string[] = [];
    await takeReadings(options[0]!, "start", new Date(START.getTime() + 30_000), scripted(START, ["1", "2", "3", "4", "5"], asked), noPrices, noInfo);
    await fake.client.predictEvidence.deleteMany({ where: { marketId: options[1]! } });
    await fake.client.predictMarket.update({ where: { id: options[1]! }, data: { status: "closed" } });
    expect(await takeReadings(options[1]!, "start", new Date(START.getTime() + 90_000), scripted(START, ["7", "7", "7", "7", "7"], asked), noPrices, noInfo)).toBe("stored");
    expect(asked).toHaveLength(5);
    expect(shape(await rows(options[1]!))).toEqual(shape(await rows(options[0]!)));
    expect(await statusOf(options[1]!)).toBe("observing");
  });

  it("reads a running field once for every option between its readings, keeping the values without the raw answers", async () => {
    const options = [await market({ rules: fieldRules(FIELD[0]!) }), await market({ rules: fieldRules(FIELD[1]!) })];
    const asked: string[] = [];
    await takeReadings(options[0]!, "start", new Date(START.getTime() + 30_000), scripted(START, ["1", "2", "3", "4", "5"], asked), noPrices, noInfo);
    const at = new Date(START.getTime() + 20 * 60_000);
    expect(await takeInterimReadings(at, Number.POSITIVE_INFINITY, scripted(new Date(at.getTime() - 30_000), ["2", "3", "4", "5", "6"], asked), noPrices, noInfo)).toBe(1);
    expect(asked).toHaveLength(10);
    for (const option of options) {
      const interim = (await rows(option)).filter((row) => row.role === "interim");
      expect(interim.map((row) => [row.value, row.rawText])).toEqual([["2", null], ["3", null], ["4", null], ["5", null], ["6", null]]);
    }
  });

  it("serves each option with its group and every other market with none", async () => {
    await market({ rules: fieldRules(FIELD[0]!), slug: "grouped", status: "open" });
    await market({ rules: fieldRules(FIELD[0]!, null), slug: "alone", status: "open" });
    expect((await marketBySlug("grouped"))?.group).toEqual(GROUP);
    expect((await marketBySlug("alone"))?.group).toBeNull();
    expect((await marketBySlug("grouped"))?.template).toBe("field");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// liquidation
// ---------------------------------------------------------------------------------------------------------------

const USER = liquidation.liquidated;
const FILLS = [...liquidation.firstOrder, ...liquidation.secondOrder];
const FIRST_FILL = Math.min(...FILLS.map((fill) => fill.time));
const LIQ_START = new Date(Math.floor(FIRST_FILL / 60_000) * 60_000 - 3_600_000);
const LIQ_END = new Date(LIQ_START.getTime() + 24 * 3_600_000);
const LIQ_RULES = { version: 1, source: "hyperliquid.fills", window: "fills", measure: "liquidations", comparator: "liquidated", threshold: null, tie: "no", windowMinutes: 1440, lateReadingMinutes: 120, unit: "liquidations", sentence: "s", coin: "BTC", side: "short" };
const clearinghouse = (at: Date) => JSON.stringify({ marginSummary: { accountValue: "1.0" }, assetPositions: [{ type: "oneWay", position: { coin: "BTC", szi: "-173.59693", liquidationPx: "60000.0" } }], time: at.getTime() + 29_000 });

describe("a liquidation market", () => {
  it("reads the position at the start and, a minute after the window, every fill of it; YES on a liquidation", async () => {
    const id = await market({ template: "liquidation", subjects: [{ key: `hl:${USER}`, name: "Rekt" }], rules: LIQ_RULES, measureFrom: LIQ_START, observesAt: LIQ_END });
    const asked: Record<string, unknown>[] = [];
    // A full page of ordinary fills first, then the page with the liquidation: the reading follows the pages.
    const ordinary = Array.from({ length: FILLS_PER_PAGE }, (_, i) => ({ coin: "ETH", px: "1.0", sz: "1.0", side: "B", time: LIQ_START.getTime() + 1_000 + i, startPosition: "0.0", dir: "Open Long", closedPnl: "0.0", hash: "0x0", oid: 1, crossed: true, fee: "0.0", tid: i + 1, feeToken: "USDC" }));
    const info = (readAt: Date) => async (body: Record<string, unknown>) => {
      asked.push(body);
      if (body.type === "clearinghouseState") return { ok: true as const, rawText: clearinghouse(LIQ_START), readAt: new Date(LIQ_START.getTime() + 30_000) };
      const rawText = JSON.stringify(body.startTime === LIQ_START.getTime() ? ordinary : FILLS);
      return { ok: true as const, rawText, readAt };
    };
    expect(await takeReadings(id, "start", new Date(LIQ_START.getTime() + 30_000), undefined, undefined, info(new Date(0)))).toBe("stored");
    expect((await rows(id)).map((row) => row.value)).toEqual(["-173.59693"]);
    expect(asked[0]).toEqual({ type: "clearinghouseState", user: USER });

    // Too soon after the window: the last fills may not be final. Nothing is stored.
    expect(await takeReadings(id, "end", new Date(LIQ_END.getTime() + 30_000), undefined, undefined, info(new Date(LIQ_END.getTime() + 30_000)))).toBe("incomplete");
    expect(await rows(id)).toHaveLength(1);

    asked.length = 0;
    expect(await takeReadings(id, "end", new Date(LIQ_END.getTime() + 90_000), undefined, undefined, info(new Date(LIQ_END.getTime() + 90_000)))).toBe("stored");
    // The second page starts at the first page's newest fill (a fill on both pages counts once).
    expect(asked.map((body) => body.startTime)).toEqual([LIQ_START.getTime(), LIQ_START.getTime() + 1_000 + FILLS_PER_PAGE - 1]);
    expect(asked[0]).toEqual({ type: "userFillsByTime", user: USER, startTime: LIQ_START.getTime(), endTime: LIQ_END.getTime(), aggregateByTime: false });
    const stored = await fake.client.predictEvidence.findMany({ where: { marketId: id, observation: { in: [...DECISION_OBSERVATIONS] } } });
    const end = stored.find((row) => row.observation === "end")!;
    expect(end.value).toBe("2");
    expect(JSON.parse(end.rawText!)).toMatchObject({ user: USER, from: LIQ_START.getTime(), to: LIQ_END.getTime(), scanned: FILLS_PER_PAGE + 4 });
    expect(decisionOf(LIQ_RULES, [`hl:${USER}` as `hl:0x${string}`], stored)?.side).toBe("yes");
    expect(await statusOf(id)).toBe("awaiting_verification");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// price_touch
// ---------------------------------------------------------------------------------------------------------------

const TOUCH_START = new Date(candles.start);
const TOUCH_END = new Date(candles.end);
const bars = JSON.parse(candles.raw) as { h: string }[];
const HIGH = bars.reduce((top, bar) => (Number(bar.h) > Number(top) ? bar.h : top), bars[0]!.h);
const touchRules = (level: string) => ({ version: 1, source: "hyperliquid.candles", window: "candles5m", measure: "extreme", comparator: "touches", threshold: null, priceSource: "hyperliquid.oracle", tie: "no", windowMinutes: 60, lateReadingMinutes: 120, unit: "price", sentence: "s", asset: "BTC", level, direction: "up" });
const oracle = (price: string) => JSON.stringify([{ universe: [{ name: "BTC" }, { name: "SOL" }] }, [{ oraclePx: price }, { oraclePx: "140.0" }]]);

describe("a price_touch market", () => {
  it("reads the oracle price at the start and the window's candles a minute after it; YES when they reach the level", async () => {
    const id = await market({ template: "price_touch", subjects: [{ key: "px:BTC", name: "BTC" }], rules: touchRules(HIGH), measureFrom: TOUCH_START, observesAt: TOUCH_END });
    const prices = async () => ({ ok: true as const, rawText: oracle("43900.0"), readAt: new Date(TOUCH_START.getTime() + 30_000) });
    expect(await takeReadings(id, "start", new Date(TOUCH_START.getTime() + 30_000), undefined, prices, noInfo)).toBe("stored");
    const asked: Record<string, unknown>[] = [];
    const info = (rawText: string) => async (body: Record<string, unknown>) => {
      asked.push(body);
      return { ok: true as const, rawText, readAt: new Date(TOUCH_END.getTime() + 90_000) };
    };
    // A missing candle: no reading.
    const gap = JSON.stringify((JSON.parse(candles.raw) as unknown[]).filter((_, i) => i !== 4));
    expect(await takeReadings(id, "end", new Date(TOUCH_END.getTime() + 90_000), undefined, undefined, info(gap))).toBe("incomplete");
    expect(await takeReadings(id, "end", new Date(TOUCH_END.getTime() + 90_000), undefined, undefined, info(candles.raw))).toBe("stored");
    expect(asked[0]).toEqual({ type: "candleSnapshot", req: { coin: "BTC", interval: "5m", startTime: TOUCH_START.getTime(), endTime: TOUCH_END.getTime() - 1 } });
    const stored = await fake.client.predictEvidence.findMany({ where: { marketId: id } });
    expect(stored.map((row) => [row.observation, row.value]).sort()).toEqual([["end", HIGH], ["start", "43900.0"]]);
    expect(decisionOf(touchRules(HIGH), ["px:BTC"], stored)?.side).toBe("yes");
    expect(decisionOf(touchRules(String(Number(HIGH) + 0.5)), ["px:BTC"], stored)?.side).toBe("no");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// the operator
// ---------------------------------------------------------------------------------------------------------------

const trader = (n: number, name: string) => ({ key: key(n), name, handle: null, face: null, page: null });
const BASE = { category: "rankings", round: false, opensAt: NOW.toISOString(), pickMinutes: 360, windowMinutes: 1440, threshold: null, seedDollars: 100, instrument: null } as const;
const FIELD_SPEC = { ...BASE, slug: "top5-alpha", template: "field", subjects: [trader(1, "@alpha"), trader(2, "@bravo"), trader(3, "@charlie"), trader(4, "@delta"), trader(5, "@echo")], pick: key(1), board: "pump.fun's perps board", group: { key: "pump-top5", title: "Who earns the most of pump.fun's top 5?" } };
const LIQ_SPEC = { ...BASE, slug: "alpha-liq", category: "perps", template: "liquidation", subjects: [trader(1, "@alpha")], coin: "BTC", side: "long", startChanceBps: 1_500 };
const TOUCH_SPEC = { ...BASE, slug: "btc-37k", category: "perps", template: "price_touch", subjects: [], instrument: "BTC", level: "37000", direction: "up", startChanceBps: 2_500 };

describe("the operator's new specs", () => {
  it("takes each type with its own terms and refuses another's", () => {
    for (const spec of [FIELD_SPEC, { ...FIELD_SPEC, leader: true }, LIQ_SPEC, TOUCH_SPEC]) expect(draftSpec.safeParse(spec).success).toBe(true);
    const refused = (spec: Record<string, unknown>) => draftSpec.safeParse(spec).error?.issues.map((issue) => issue.message).join(" | ");
    expect(refused({ ...FIELD_SPEC, pick: null })).toContain("field takes the option's trader as pick");
    expect(refused({ ...FIELD_SPEC, pick: key(7) })).toContain("field takes the option's trader as pick");
    expect(refused({ ...FIELD_SPEC, coin: "BTC" })).toContain("coin belongs to another template than field");
    expect(refused({ ...FIELD_SPEC, subjects: [trader(1, "@a")] })).toContain("field takes two to 5 different traders");
    expect(refused({ ...FIELD_SPEC, leader: true, pick: key(2) })).toContain("a leader option names its board and lists the pick first");
    expect(refused({ ...LIQ_SPEC, startChanceBps: null })).toContain("50% is wrong for a liquidation");
    expect(refused({ ...LIQ_SPEC, side: null })).toContain("liquidation takes the coin and the side");
    expect(refused({ ...TOUCH_SPEC, subjects: [trader(1, "@a")] })).toContain("price_touch takes no trader");
    expect(refused({ ...TOUCH_SPEC, pickMinutes: 361 })).toContain("five-minute mark");
    expect(refused({ ...TOUCH_SPEC, round: true, windowMinutes: 15 })).toContain("never a round");
    expect(refused({ ...BASE, slug: "a-vs-b", template: "head_to_head", subjects: [trader(1, "@a"), trader(2, "@b")], windowMinutes: 60 })).toContain("15 minutes (a round) or 24 hours");
    expect(refused({ ...LIQ_SPEC, startChanceBps: 50 })).toBeDefined();
  });

  it("freezes plain words and the rule for each type", () => {
    const times = timesOf(draftSpec.parse(FIELD_SPEC));
    const field = wordsOf(draftSpec.parse(FIELD_SPEC), times);
    expect(field.question).toBe("Will @alpha earn the most of the top 5 on pump.fun's perps board in the 24 hours after picks close?");
    expect(field.rules).toMatchObject({ comparator: "pick_gt_field", pick: key(1), board: "pump.fun's perps board", group: FIELD_SPEC.group, source: "hyperliquid.portfolio", window: "perpAllTime" });
    expect(field.rules.sentence).toContain("@alpha, @bravo, @charlie, @delta and @echo");
    expect(field.rules.sentence).toContain("nobody wins and every option of this field pays NO");
    expect(field.rules.sentence).toContain('Every option of "Who earns the most of pump.fun\'s top 5?" settles on these same readings');
    expect(wordsOf(draftSpec.parse({ ...FIELD_SPEC, leader: true }), times).question).toBe("Will @alpha stay #1 on pump.fun's perps board: earn the most of its top 5 in the 24 hours after picks close?");
    expect(wordsOf(draftSpec.parse({ ...FIELD_SPEC, board: null, group: null }), times).question).toBe("Will @alpha earn the most of these 5 traders on Hyperliquid in the 24 hours after picks close?");
    const liq = wordsOf(draftSpec.parse(LIQ_SPEC), times);
    expect(liq.question).toBe("Will @alpha get liquidated on their BTC long in the 24 hours after picks close?");
    expect(liq.rules).toMatchObject({ source: "hyperliquid.fills", comparator: "liquidated", coin: "BTC", side: "long", unit: "liquidations" });
    expect(liq.rules.sentence).toContain("a partial liquidation included");
    const touch = wordsOf(draftSpec.parse(TOUCH_SPEC), times);
    expect(touch.question).toBe("Will BTC hit $37,000 in the 24 hours after picks close?");
    expect(touch.rules).toMatchObject({ source: "hyperliquid.candles", comparator: "touches", asset: "BTC", level: "37000", direction: "up", unit: "price" });
    expect(wordsOf(draftSpec.parse({ ...TOUCH_SPEC, level: "40000", direction: "down", windowMinutes: 10080 }), times).question).toBe("Will BTC drop to $40,000 in the 7 days after picks close?");
    expect(wordsOf(draftSpec.parse({ ...TOUCH_SPEC, windowMinutes: 60 }), times).question).toBe("Will BTC hit $37,000 in the hour after picks close?");
  });

  it("opens each type at a sensible chance: one in N for a field option, the operator's own for the others, 50% as before", () => {
    expect(startChanceOf(draftSpec.parse(FIELD_SPEC))).toBe(2_000);
    expect(startChanceOf(draftSpec.parse({ ...FIELD_SPEC, subjects: FIELD_SPEC.subjects.slice(0, 3), group: null }))).toBe(3_333);
    expect(startChanceOf(draftSpec.parse({ ...FIELD_SPEC, startChanceBps: 4_000 }))).toBe(4_000);
    expect(startChanceOf(draftSpec.parse(LIQ_SPEC))).toBe(1_500);
    expect(startChanceOf(draftSpec.parse(TOUCH_SPEC))).toBe(2_500);
    expect(startChanceOf(draftSpec.parse({ ...BASE, slug: "a-vs-b", template: "head_to_head", subjects: [trader(1, "@a"), trader(2, "@b")] }))).toBe(5_000);
  });

  it("drafts a group's options on one field and one set of times, each trader once", async () => {
    const first = await draftMarket(draftSpec.parse(FIELD_SPEC), "op", NOW);
    await draftMarket(draftSpec.parse({ ...FIELD_SPEC, slug: "top5-bravo", pick: key(2) }), "op", NOW);
    const stored = await fake.client.predictMarket.findUniqueOrThrow({ where: { id: first.id } });
    expect(stored.initialPriceBps).toBe(2_000);
    expect(stored.template).toBe("field");
    const refusal = async (spec: Record<string, unknown>) => {
      try {
        await draftMarket(draftSpec.parse(spec), "op", NOW);
        return null;
      } catch (error) {
        return (error as Error).message;
      }
    };
    expect(await refusal({ ...FIELD_SPEC, slug: "top5-again", pick: key(1) })).toContain("already about this trader");
    expect(await refusal({ ...FIELD_SPEC, slug: "top5-order", pick: key(3), subjects: [...FIELD_SPEC.subjects].reverse() })).toContain("another field of traders");
    expect(await refusal({ ...FIELD_SPEC, slug: "top5-later", pick: key(3), opensAt: new Date(NOW.getTime() + 60_000).toISOString() })).toContain("other times");
    expect(await refusal({ ...FIELD_SPEC, slug: "top5-title", pick: key(3), group: { key: "pump-top5", title: "Another title" } })).toContain("another title");
    const touch = await draftMarket(draftSpec.parse(TOUCH_SPEC), "op", NOW);
    const touchRow = await fake.client.predictMarket.findUniqueOrThrow({ where: { id: touch.id } });
    expect(touchRow).toMatchObject({ instrument: "BTC", initialPriceBps: 2_500, beneficiaries: [] });
    expect(touchRow.subjects).toEqual([{ kind: "asset", key: "px:BTC", name: "BTC", handle: null, face: "/logos/tickers/BTC.png", page: null }]);
  });
});

describe("settling a field option beside its group", () => {
  const settled = async (marketId: string) => executePredictOperator({ tool: "settle", target: marketId }, "op", new Date(END.getTime() + 3_600_000));

  async function readGroup(): Promise<string[]> {
    const options = [await market({ rules: fieldRules(FIELD[0]!) }), await market({ rules: fieldRules(FIELD[1]!) }), await market({ rules: fieldRules(FIELD[2]!) })];
    await takeReadings(options[0]!, "start", new Date(START.getTime() + 30_000), scripted(START, ["1000", "1000", "1000", "1000", "1000"], []), noPrices, noInfo);
    await takeReadings(options[0]!, "end", new Date(END.getTime() + 30_000), scripted(END, ["1100", "1500", "1200", "950", "1000"], []), noPrices, noInfo);
    return options;
  }

  it("signs the winner's YES and every other option's NO from the one shared reading", async () => {
    const options = await readGroup();
    expect((await settled(options[1]!)).says).toBe("Both readings are stored: YES wins.");
    expect((await settled(options[0]!)).says).toBe("Both readings are stored: NO wins.");
  });

  it("refuses an option whose group holds other readings, or another option already settled YES", async () => {
    const options = await readGroup();
    await fake.client.predictEvidence.updateMany({ where: { marketId: options[2]!, subject: FIELD[2]!, observation: "end" }, data: { value: "9999" } });
    const other = await settled(options[1]!);
    expect(other.says).toContain("holds other readings than this one");
    expect("change" in other ? other.change : null).toBeNull();
    await fake.client.predictEvidence.updateMany({ where: { marketId: options[2]!, subject: FIELD[2]!, observation: "end" }, data: { value: "1200" } });
    await fake.client.predictDecision.create({ data: { marketId: options[0]!, side: "yes", evidenceVersion: 1, values: [], decidedBy: "op" } });
    expect((await settled(options[1]!)).says).toContain("was settled YES");
  });
});
