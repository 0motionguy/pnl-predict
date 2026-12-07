import { describe, expect, it, vi } from "vitest";

import liquidation from "@/lib/perps/__fixtures__/hl-liquidation-fills.json";
import state from "@/lib/perps/__fixtures__/hl-state.json";

import candles from "./__fixtures__/hl-btc-candles-5m.json";

/**
 * THE NEW MARKET TYPES, DECIDED FROM STORED EVIDENCE ONLY (who leads a board, will a trader be liquidated, will a coin
 * touch a price). Pure: the readings' parsers on real
 * Hyperliquid answers (recorded, never asked live here), and each decision's winner, tie and missing reading.
 */

vi.mock("server-only", () => ({}));
vi.mock("@/lib/db", () => ({ db: () => { throw new Error("no database in this test"); } }));
vi.mock("@/lib/observability/log", () => ({ log: () => undefined }));

const { candleExtremeOf, decisionOf, liquidationCountOf, liquidationFillsOf, liquidationOrdersOf, liquidationTextOf, positionOf } = await import("./result");
const { predictFixtures } = await import("./fixtures");
const { headline, marketTitle, outcomeWords, soloRule, soloTitle } = await import("@/components/zterm/predict/predict-format");

const key = (n: number) => `hl:0x${String(n).repeat(40)}` as const;
const T0 = new Date("2026-12-06T12:00:00.000Z");
const T1 = new Date(T0.getTime() + 24 * 3_600_000);

// ---------------------------------------------------------------------------------------------------------------
// field: one option of up to five traders
// ---------------------------------------------------------------------------------------------------------------

const FIELD = [key(1), key(2), key(3), key(4), key(5)];
const fieldRules = (pick: string) => ({ version: 1, source: "hyperliquid.portfolio", window: "perpAllTime", measure: "change", comparator: "pick_gt_field", threshold: null, tie: "no", windowMinutes: 1440, lateReadingMinutes: 120, unit: "USD", sentence: "s", pick });
/** Every trader's start at 1,000 and end at 1,000 + its change, read a second after each reading's time. */
const fieldEvidence = (changes: readonly number[], keys: readonly string[] = FIELD) =>
  keys.flatMap((subject, i) => [
    { subject, observation: "start", value: "1000", sourceAt: new Date(T0.getTime() + 1_000) },
    { subject, observation: "end", value: String(1000 + changes[i]!), sourceAt: new Date(T1.getTime() + 1_000) },
  ]);

describe("a field option (pick_gt_field)", () => {
  it("is YES for the trader who earned the most, NO for every other option: one winner on one reading", () => {
    const evidence = fieldEvidence([100, 500, 200, -50, 0]);
    const sides = FIELD.map((pick) => decisionOf(fieldRules(pick), FIELD, evidence)?.side);
    expect(sides).toEqual(["no", "yes", "no", "no", "no"]);
    expect(decisionOf(fieldRules(FIELD[1]!), FIELD, evidence)?.values.map((value) => value.change)).toEqual(["100", "500", "200", "-50", "0"]);
  });

  it("pays NO to every option when two share the top", () => {
    const evidence = fieldEvidence([500, 500, 1, 2, 3]);
    expect(FIELD.map((pick) => decisionOf(fieldRules(pick), FIELD, evidence)?.side)).toEqual(["no", "no", "no", "no", "no"]);
  });

  it("decides nothing while any trader's reading is missing, for a pick outside the field, or a field over five", () => {
    const missing = fieldEvidence([100, 500, 200, -50, 0]).filter((row) => !(row.subject === FIELD[3] && row.observation === "end"));
    expect(FIELD.map((pick) => decisionOf(fieldRules(pick), FIELD, missing))).toEqual([null, null, null, null, null]);
    expect(decisionOf(fieldRules(key(7)), FIELD, fieldEvidence([1, 2, 3, 4, 5]))).toBeNull();
    const six = [...FIELD, key(6)];
    expect(decisionOf(fieldRules(FIELD[0]!), six, fieldEvidence([9, 1, 1, 1, 1, 1], six))).toBeNull();
    expect(decisionOf(fieldRules(FIELD[0]!), [FIELD[0]!], fieldEvidence([9], [FIELD[0]!]))).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// liquidation
// ---------------------------------------------------------------------------------------------------------------

const USER = liquidation.liquidated;
const fills = [...liquidation.firstOrder, ...liquidation.secondOrder];
const times = fills.map((fill) => fill.time);
const FROM = Math.min(...times) - 60_000;
const TO = Math.max(...times) + 60_000;
const page = JSON.stringify(fills);

describe("the liquidation reading", () => {
  it("reads the position's signed size and the answer's own time from a real clearinghouseState", () => {
    const raw = JSON.stringify(state.legendMain);
    expect(positionOf(raw, "ZEC")).toEqual({ size: "1562.15", sourceAt: new Date(state.legendMain.time) });
    expect(positionOf(raw, "BTC")).toEqual({ size: "0", sourceAt: new Date(state.legendMain.time) });
    expect(positionOf("{", "BTC")).toBeNull();
    expect(positionOf(JSON.stringify({ ...state.legendMain, time: undefined }), "BTC")).toBeNull();
  });

  it("counts the liquidation ORDERS of the user's side on the coin from real fills: two orders, four fills", () => {
    const found = liquidationFillsOf([page], USER, FROM, TO)!;
    expect(found).toMatchObject({ scanned: 4 });
    expect(found.fills).toHaveLength(4);
    expect(liquidationOrdersOf(found.fills, "BTC", "short")).toBe(2);
    expect(liquidationOrdersOf(found.fills, "BTC", "long")).toBe(0);
    expect(liquidationOrdersOf(found.fills, "ETH", "short")).toBe(0);
  });

  it("never counts the maker's fill naming the other wallet, a fill outside the window, or a fill read twice", () => {
    expect(liquidationFillsOf([JSON.stringify(liquidation.makerSide)], liquidation.maker, FROM, TO)!.fills).toHaveLength(0);
    expect(liquidationFillsOf([page], USER, FROM, Math.min(...times) - 1)!.fills).toHaveLength(0);
    expect(liquidationFillsOf([page, page], USER, FROM, TO)!.fills).toHaveLength(4);
    expect(liquidationFillsOf(["{"], USER, FROM, TO)).toBeNull();
    expect(liquidationFillsOf([JSON.stringify({ error: "x" })], USER, FROM, TO)).toBeNull();
  });

  it("keeps a text that gives its own count again, and only for its own user", () => {
    const text = liquidationTextOf(USER, FROM, TO, [page], liquidationFillsOf([page], USER, FROM, TO)!);
    expect(liquidationCountOf(text, USER, { coin: "BTC", side: "short" })).toBe(2);
    expect(liquidationCountOf(text, liquidation.maker, { coin: "BTC", side: "short" })).toBeNull();
    expect(liquidationCountOf("{", USER, { coin: "BTC", side: "short" })).toBeNull();
  });
});

describe("a liquidation market (liquidated)", () => {
  const trader = `hl:${USER}` as `hl:0x${string}`;
  const rules = (side: "long" | "short") => ({ version: 1, source: "hyperliquid.fills", window: "fills", measure: "liquidations", comparator: "liquidated", threshold: null, tie: "no", windowMinutes: 1440, lateReadingMinutes: 120, unit: "liquidations", sentence: "s", coin: "BTC", side });
  const text = liquidationTextOf(USER, FROM, TO, [page], liquidationFillsOf([page], USER, FROM, TO)!);
  const none = liquidationTextOf(USER, FROM, TO, ["[]"], liquidationFillsOf(["[]"], USER, FROM, TO)!);
  const start = { subject: trader, observation: "start", value: "-173.59693", sourceAt: new Date(FROM + 1_000) };
  const end = (value: string, rawText: string | null) => ({ subject: trader, observation: "end", value, sourceAt: new Date(TO), rawText });

  it("is YES when a liquidation hit the position, NO when none did", () => {
    expect(decisionOf(rules("short"), [trader], [start, end("2", text)])).toEqual({ side: "yes", values: [{ subject: trader, start: "-173.59693", end: "2", change: "2" }] });
    expect(decisionOf(rules("short"), [trader], [start, end("0", none)])?.side).toBe("no");
    expect(decisionOf(rules("long"), [trader], [start, end("0", text)])?.side).toBe("no");
  });

  it("decides nothing on a missing reading, a value its own stored text does not give, or an end with no stored text", () => {
    expect(decisionOf(rules("short"), [trader], [end("2", text)])).toBeNull();
    expect(decisionOf(rules("short"), [trader], [start])).toBeNull();
    expect(decisionOf(rules("short"), [trader], [start, end("0", text)])).toBeNull();
    expect(decisionOf(rules("short"), [trader], [start, end("2", null)])).toBeNull();
    expect(decisionOf({ ...rules("short"), coin: "not a coin!" }, [trader], [start, end("2", text)])).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// price_touch
// ---------------------------------------------------------------------------------------------------------------

const bars = JSON.parse(candles.raw) as { t: number; h: string; l: string }[];
const HIGH = bars.reduce((top, bar) => (Number(bar.h) > Number(top) ? bar.h : top), bars[0]!.h);
const LOW = bars.reduce((bottom, bar) => (Number(bar.l) < Number(bottom) ? bar.l : bottom), bars[0]!.l);

describe("the candles reading", () => {
  it("takes the highest high or the lowest low of every five-minute bar of the window from a real candleSnapshot", () => {
    expect(candleExtremeOf(candles.raw, "BTC", candles.start, candles.end, "up")).toEqual({ extreme: HIGH, bars: 12 });
    expect(candleExtremeOf(candles.raw, "BTC", candles.start, candles.end, "down")).toEqual({ extreme: LOW, bars: 12 });
    // A shorter window inside the answer: only its own bars.
    expect(candleExtremeOf(candles.raw, "BTC", candles.end - 300_000, candles.end, "up")).toEqual({ extreme: bars.at(-1)!.h, bars: 1 });
  });

  it("is nothing for a missing bar, a doubled one, another coin's, or a window that is not whole bars", () => {
    expect(candleExtremeOf(candles.raw, "BTC", candles.start, candles.end + 300_000, "up")).toBeNull();
    expect(candleExtremeOf(JSON.stringify([...bars, bars[3]]), "BTC", candles.start, candles.end, "up")).toBeNull();
    expect(candleExtremeOf(JSON.stringify(bars.filter((_, i) => i !== 5)), "BTC", candles.start, candles.end, "up")).toBeNull();
    expect(candleExtremeOf(candles.raw, "SOL", candles.start, candles.end, "up")).toBeNull();
    expect(candleExtremeOf(candles.raw, "BTC", candles.start + 1, candles.end, "up")).toBeNull();
    expect(candleExtremeOf("{", "BTC", candles.start, candles.end, "up")).toBeNull();
  });
});

describe("a price_touch market (touches)", () => {
  const rules = (level: string, direction: "up" | "down") => ({ version: 1, source: "hyperliquid.candles", window: "candles5m", measure: "extreme", comparator: "touches", threshold: null, priceSource: "hyperliquid.oracle", tie: "no", windowMinutes: 60, lateReadingMinutes: 120, unit: "price", sentence: "s", asset: "BTC", level, direction });
  const start = { subject: "px:BTC" as const, observation: "start", value: "43900.0", sourceAt: new Date(candles.start + 30_000) };
  const end = (value: string, rawText: string | null = candles.raw) => ({ subject: "px:BTC" as const, observation: "end", value, sourceAt: new Date(candles.end), rawText });

  it("is YES at or beyond the level (a touch counts), NO short of it", () => {
    expect(decisionOf(rules(HIGH, "up"), ["px:BTC"], [start, end(HIGH)])?.side).toBe("yes");
    expect(decisionOf(rules("40000", "up"), ["px:BTC"], [start, end(HIGH)])?.side).toBe("yes");
    expect(decisionOf(rules(String(Number(HIGH) + 1), "up"), ["px:BTC"], [start, end(HIGH)])?.side).toBe("no");
    expect(decisionOf(rules(LOW, "down"), ["px:BTC"], [start, end(LOW)])?.side).toBe("yes");
    expect(decisionOf(rules(String(Number(LOW) - 1), "down"), ["px:BTC"], [start, end(LOW)])?.side).toBe("no");
    expect(decisionOf(rules(HIGH, "up"), ["px:BTC"], [start, end(HIGH)])?.values).toEqual([{ subject: "px:BTC", start: "43900.0", end: HIGH, change: String(Number(HIGH) - 43900) }]);
  });

  it("decides nothing on a missing reading, a value its stored candles do not give, or another coin", () => {
    expect(decisionOf(rules(HIGH, "up"), ["px:BTC"], [start])).toBeNull();
    expect(decisionOf(rules(HIGH, "up"), ["px:BTC"], [end(HIGH)])).toBeNull();
    expect(decisionOf(rules("40000", "up"), ["px:BTC"], [start, end("99999")])).toBeNull();
    expect(decisionOf(rules(HIGH, "up"), ["px:BTC"], [start, end(HIGH, null)])).toBeNull();
    expect(decisionOf(rules(HIGH, "up"), ["px:SOL"], [{ ...start, subject: "px:SOL" }, { ...end(HIGH), subject: "px:SOL" }])).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------------------------
// the words on screen (predict-format), in plain English
// ---------------------------------------------------------------------------------------------------------------

describe("the new types in plain words", () => {
  const base = predictFixtures(T0).markets[0]!;
  const traders = FIELD.map((subject, i) => ({ kind: "trader" as const, key: subject, name: `T${i}`, handle: ["alpha", "bravo", "charlie", "delta", "echo"][i]!, face: null, page: null }));
  const view = (over: Partial<typeof base>) => ({ ...base, yesLabel: "Yes", noLabel: "No", ...over });
  const field = view({ template: "field", subjects: traders, group: { key: "top5", title: "Who earns the most of the top 5?" }, rules: { ...base.rules, ...fieldRules(FIELD[1]!), comparator: "pick_gt_field" } as typeof base.rules });
  const liq = view({ template: "liquidation", subjects: [traders[0]!], group: null, rules: { ...base.rules, comparator: "liquidated", coin: "BTC", side: "long", windowMinutes: 60 } as typeof base.rules });
  const touch = view({ template: "price_touch", subjects: [{ kind: "asset", key: "px:BTC", name: "BTC", handle: null, face: null, page: null }], group: null, rules: { ...base.rules, comparator: "touches", asset: "BTC", level: "37000", direction: "up", windowMinutes: 10080 } as typeof base.rules });

  it("titles each market short and says what each side winning means", () => {
    expect(soloTitle(field)).toBe("Will @bravo take #1 in 24h?");
    expect(soloTitle({ ...field, rules: { ...field.rules, leader: true } })).toBe("Will @bravo stay #1 in 24h?");
    expect(headline(field)).toBe("Who earns the most of the top 5?");
    expect(marketTitle(field)).toBe("Will @bravo take #1 in 24h?");
    expect([outcomeWords(field, "yes"), outcomeWords(field, "no")]).toEqual(["@bravo earned the most", "@bravo did not earn the most"]);
    expect(soloTitle(liq)).toBe("Will @alpha's BTC long get liquidated in 1h?");
    expect(headline(liq)).toBe("Will @alpha's BTC long get liquidated in 1h?");
    expect([outcomeWords(liq, "yes"), outcomeWords(liq, "no")]).toEqual(["@alpha got liquidated", "@alpha was not liquidated"]);
    expect(soloTitle(touch)).toBe("Will BTC hit $37,000 in 7d?");
    expect([outcomeWords(touch, "yes"), outcomeWords(touch, "no")]).toEqual(["BTC hit $37,000", "BTC did not hit $37,000"]);
    expect(outcomeWords({ ...touch, rules: { ...touch.rules, direction: "down" } }, "yes")).toBe("BTC dropped to $37,000");
  });

  it("states each rule in plain terms, without a clock", () => {
    expect(soloRule(field)).toBe(
      "Pays Yes if @bravo earns more on Hyperliquid than each of @alpha, @charlie, @delta, @echo in the 24 hours after picks close: closed and open profit together, open positions at their current price. If two or more tie for the most, every option pays No. Every option settles on the same readings, so at most one pays Yes.",
    );
    expect(soloRule(liq)).toBe("Pays Yes if Hyperliquid liquidates any part of @alpha's BTC long in the hour after picks close, a partial liquidation included; No otherwise, also if they close the position themselves.");
    expect(soloRule(touch)).toBe("Pays Yes if BTC trades at $37,000 or higher on Hyperliquid's BTC perp at any moment of the 7 days after picks close (the five-minute candles' highs); No otherwise.");
  });
});
