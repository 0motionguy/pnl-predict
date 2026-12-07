import { describe, expect, it } from "vitest";

import { predictFixtures } from "@/lib/predict/fixtures";

import {
  cents,
  chance,
  coinsOf,
  dollars,
  headline,
  nameOf,
  outcomeWords,
  percent,
  phaseOf,
  openOrder,
  pickName,
  raceNow,
  raceOf,
  returnBetween,
  sheetTitle,
  sideLabel,
  soloTitle,
  span,
  timeLine,
  tokens,
  usdShort,
  usdText,
  versusQuestion,
  versusRule,
  windowWords,
} from "./predict-format";
import { sampleQuote } from "./predict-sample";

const NOW = new Date("2026-12-05T10:00:00.000Z");

describe("predict-format", () => {
  it("draws test dollars from micro-units and nothing for an unreadable value", () => {
    expect(dollars("25000000")).toBe("$25.00");
    expect(dollars("1234567890")).toBe("$1,234.56");
    expect(dollars("-500000")).toBe("−$0.50");
    expect(dollars("12.5")).toBeNull();
    expect(dollars(null)).toBeNull();
    expect(tokens("42291000")).toBe("42.29");
  });

  it("keeps Hyperliquid's dollars as written, signed only when asked", () => {
    expect(usdText("2499.75", true)).toBe("+$2,499.75");
    expect(usdText("-9500.25")).toBe("−$9,500.25");
    expect(usdText("0", true)).toBe("$0.00");
    expect(usdText("abc")).toBeNull();
  });

  it("says prices as chance and cents, spans in two units, windows in words", () => {
    expect(chance(0.57)).toBe("57%");
    expect(cents(0.43)).toBe("43¢");
    expect(span(5 * 3_600_000 + 20 * 60_000)).toBe("5h 20m");
    expect(span(4 * 60_000 + 5_000)).toBe("4m 05s");
    expect(span(-1)).toBe("0m 00s");
    expect(span(2 * 86_400_000 + 3 * 3_600_000)).toBe("2d 3h");
    expect(windowWords(1440)).toBe("24 hours");
    expect(windowWords(15)).toBe("15 minutes");
  });

  it("names each market's phase from its own status and fixed times", () => {
    const { markets } = predictFixtures(NOW);
    const by = (id: string) => markets.find((one) => one.id === id)!;
    const t = NOW.getTime();
    expect(phaseOf(by("fixture-open-24h"), t)).toEqual({ word: "Open", detail: "Picks close in 5h 20m", tone: "open" });
    expect(phaseOf(by("fixture-open-24h"), Date.parse(by("fixture-open-24h").closesAt) + 1).word).toBe("Closed");
    expect(phaseOf(by("fixture-observing-24h"), t).detail).toBe("End reading in 18h 00m");
    expect(phaseOf(by("fixture-resolved-24h"), t)).toMatchObject({ word: "Settled", tone: "yes", detail: `${nameOf(by("fixture-resolved-24h").subjects[0]!)} won` });
    expect(phaseOf(by("fixture-void-24h"), t).tone).toBe("void");
  });

  it("says a player's win by the player whatever the label, a plain Yes or No by what it meant, and keeps a label that already says it", () => {
    const { markets } = predictFixtures(NOW);
    const base = markets.find((one) => one.id === "fixture-resolved-24h")!;
    // A side that is a player is said by its player (never "C makes more").
    expect(outcomeWords(base, "yes")).toBe(`${nameOf(base.subjects[0]!)} won`);
    const worded = { ...base, template: "threshold" as const, subjects: base.subjects.slice(0, 1) };
    expect(outcomeWords(worded, "yes")).toBe("C makes more");
    const plain = { ...base, yesLabel: "Yes", noLabel: "No" };
    const [a, b] = plain.subjects.map(nameOf);
    expect(outcomeWords(plain, "yes")).toBe(`${a} won`);
    expect(outcomeWords(plain, "no")).toBe(`${b} won`);
    const up = { ...plain, rules: { ...plain.rules, comparator: "gt_threshold" as const, threshold: "0" } };
    expect(outcomeWords(up, "yes")).toBe(`${a} ended in profit`);
    expect(outcomeWords(up, "no")).toBe(`${a} did not end in profit`);
    const over = { ...up, rules: { ...up.rules, threshold: "5000" } };
    expect(outcomeWords(over, "no")).toBe(`${a} did not earn more than $5000`);
    expect(phaseOf(plain, NOW.getTime()).detail).toBe(`${a} won`);
    expect([sideLabel(plain, "yes"), sideLabel(plain, "no")]).toEqual([null, null]);
    expect(sideLabel({ ...plain, noLabel: " NO " }, "no")).toBeNull();
    expect(sideLabel(base, "yes")).toBe("C makes more");
  });

  it("words a trader vs a coin as two sides: the trader beat the coin or did not, who does better, the money moved never counts", () => {
    const { markets } = predictFixtures(NOW);
    const vs = markets.find((one) => one.id === "fixture-a-vs-btc-settled")!;
    expect(outcomeWords(vs, "yes")).toBe("Fixture trader A beat BTC");
    expect(outcomeWords(vs, "no")).toBe("BTC beat Fixture trader A");
    expect([pickName(vs, "yes"), pickName(vs, "no")]).toEqual(["Fixture trader A", "BTC"]);
    expect(headline(vs)).toBe("Who gains more?");
    expect(versusQuestion(vs)).toBe("Who gains more in the 24 hours after picks close: Fixture trader A's Hyperliquid account or BTC's price?");
    expect(versusRule(vs)).toBe("Fixture trader A wins if their account grows by a bigger per cent than BTC's price in the 24 hours after picks close. Money moved in or out of the account never counts as profit. A tie goes to BTC.");
    expect(soloTitle(vs)).toBe(vs.question);
  });

  it("titles a one-trader card short: in profit, or over a sum, in its window", () => {
    const { markets } = predictFixtures(NOW);
    const up = markets.find((one) => one.id === "fixture-awaiting-24h")!;
    expect(soloTitle(up)).toBe("Fixture trader A in profit over 24h?");
    expect(soloTitle({ ...up, rules: { ...up.rules, threshold: "5000" } })).toBe("Fixture trader A earns over $5,000.00 in 24h?");
    expect(soloTitle({ ...up, rules: { ...up.rules, threshold: "0", windowMinutes: 15 } })).toBe("Fixture trader A in profit over 15m?");
  });

  it("says a return as a signed per cent, and works one out from two readings the way the rule does", () => {
    expect([percent(0.0152), percent("-0.07"), percent(0), percent("-0.00001"), percent(null), percent("abc")]).toEqual(["+1.52%", "−7.00%", "0.00%", "0.00%", null, null]);
    const { markets } = predictFixtures(NOW);
    const vs = markets.find((one) => one.id === "fixture-a-vs-sol-24h")!;
    const [aStart, solStart, aNow, solNow] = vs.readings;
    // SOL 140 -> 137.2: -2 %. The trader: PnL +1,500 on an account of 100,000 -> 101,500 (no money moved): +1.5 %.
    expect(returnBetween(solStart!, solNow!)).toBeCloseTo(-0.02, 12);
    expect(returnBetween(aStart!, aNow!)).toBeCloseTo(0.015, 12);
    // A deposit is not a gain: +1,500 PnL while the account went 100,000 -> 151,500 is 3,000 / 250,000 = 1.2 %.
    expect(returnBetween(aStart!, { ...aNow!, equity: "151500.00" })).toBeCloseTo(0.012, 12);
    // Nothing without the account value, or for an account that held nothing.
    const bare = { ...aNow! };
    delete bare.equity;
    expect(returnBetween(aStart!, bare)).toBeNull();
    expect(returnBetween({ ...aStart!, value: "0", equity: "0" }, { ...aNow!, value: "0", equity: "0" })).toBeNull();
    expect(returnBetween({ ...solStart!, value: "0" }, solNow!)).toBeNull();
  });

  it("gives a sample quote only for a sample market, matching the fixture's own figures", () => {
    const { markets, quote } = predictFixtures(NOW);
    const open = markets[0]!;
    const sample = sampleQuote(open, "yes", 25, NOW.getTime())!;
    expect(sample.amountIn).toBe(quote.amountIn);
    expect(sample.fee).toBe(quote.fee);
    expect(Math.abs(Number(sample.tokensOut) - Number(quote.tokensOut)) / Number(quote.tokensOut)).toBeLessThan(0.01);
    expect(Math.abs(sample.impactBps - quote.impactBps)).toBeLessThan(5);
    // The No side moves the No price up from its own price, never from Yes's.
    const no = sampleQuote(open, "no", 25, NOW.getTime())!;
    expect(no.priceBefore).toBeCloseTo(0.43, 6);
    expect(no.priceAfter).toBeGreaterThan(no.priceBefore);
    const { fixture: _drop, ...live } = open;
    expect(sampleQuote(live, "yes", 25, NOW.getTime())).toBeNull();
  });
});

describe("predict-format, the card's race and its one line of time", () => {
  const all = predictFixtures(NOW).markets;
  const by = (id: string) => all.find((one) => one.id === id)!;

  it("writes dollars short and signed for a card's big figure", () => {
    expect([usdShort(1762.39), usdShort(-1233.92), usdShort(18_400), usdShort(3_400_000), usdShort(412.4), usdShort(12.4), usdShort(-0.001), usdShort(0)]).toEqual(["+$1.8k", "−$1.2k", "+$18k", "+$3.4M", "+$412", "+$12.40", "$0", "$0"]);
    expect(usdShort(1_000)).toBe("+$1k");
    expect(usdShort(Number.NaN)).toBeNull();
  });

  it("draws a race only from stored readings once the window runs: each trader's PnL since the start", () => {
    const observing = by("fixture-observing-24h");
    const race = raceOf(observing)!;
    expect(race.unit).toBe("USD");
    expect(race.lines.map((line) => line.side)).toEqual(["yes", "no"]);
    expect(race.lines[0]!.points.map(([, v]) => v)).toEqual([0, 184102.9 - 182340.51]);
    expect(raceNow(race, "yes")).toEqual({ text: "+$1.8k", value: 184102.9 - 182340.51 });
    expect(raceNow(race, "no")?.text).toBe("+$1.2k");
    // A market still taking picks has no race (its window has not started), nor does a void one.
    expect(raceOf(by("fixture-open-24h"))).toBeNull();
    expect(raceOf(by("fixture-void-24h"))).toBeNull();
    // A start without a later reading draws nothing; a race where nothing moved is never a flat line.
    expect(raceOf({ ...observing, readings: observing.readings.filter((one) => one.role === "start") })).toBeNull();
    expect(raceOf({ ...observing, readings: observing.readings.map((one) => ({ ...one, value: "100" })) })).toBeNull();
    expect(raceNow(null, "yes")).toBeNull();
  });

  it("a trader vs a coin races on returns, the deposit never counted as a gain", () => {
    const vs = all.find((one) => one.template === "versus_asset" && one.status === "observing")!;
    const race = raceOf(vs)!;
    expect(race.unit).toBe("return");
    expect(raceNow(race, "yes")?.text).toBe("+1.50%");
    expect(raceNow(race, "no")?.text).toBe("−2.00%");
    expect(raceNow(race, "no")!.value).toBeLessThan(0);
  });

  it("puts a trader against a coin first among the open markets, then the soonest to close (his main format)", () => {
    const open = by("fixture-open-24h");
    const vs = all.find((one) => one.template === "versus_asset")!;
    const soon = { ...open, id: "soon", closesAt: new Date(Date.parse(vs.closesAt) - 3_600_000).toISOString() };
    const late = { ...vs, id: "late", closesAt: new Date(Date.parse(soon.closesAt) + 9 * 3_600_000).toISOString() };
    // The coin market closes last of the three, and still leads; the two trader pairs follow, the soonest to close first.
    const pairs = [soon, open].sort((a, b) => Date.parse(a.closesAt) - Date.parse(b.closesAt)).map((one) => one.id);
    expect([soon, open, late].sort(openOrder).map((one) => one.id)).toEqual(["late", ...pairs]);
    expect(Date.parse(late.closesAt)).toBeGreaterThan(Math.max(Date.parse(soon.closesAt), Date.parse(open.closesAt)));
  });

  it("says the time in one line: the window and when picks close, coloured by how soon; the result after", () => {
    const open = by("fixture-open-24h");
    const closes = Date.parse(open.closesAt);
    expect(timeLine(open, closes - (2 * 3_600_000 + 7 * 60_000))).toEqual({ text: "24h race · picks close in 2h 07m", urgency: "calm" });
    expect(timeLine(open, closes - 29 * 60_000)?.urgency).toBe("soon");
    expect(timeLine(open, closes - 4 * 60_000 - 5_000)).toEqual({ text: "24h race · picks close in 4m 05s", urgency: "now" });
    expect(timeLine(open, closes - 3_600_000, true)?.text).toBe("Picks close in 1h 00m");
    expect(timeLine(open, Date.parse(open.opensAt) - 60_000)?.text).toMatch(/^Opens in /);
    const observing = by("fixture-observing-24h");
    expect(timeLine(observing, Date.parse(observing.observesAt) - 3_600_000)?.text).toBe("Result in 1h 00m");
    expect(timeLine(observing, Date.parse(observing.observesAt) - 30_000)?.text).toBe("Result soon");
    expect(timeLine(by("fixture-resolved-24h"), NOW.getTime())).toBeNull();
    expect(timeLine(by("fixture-void-24h"), NOW.getTime())?.text).toBe("Void");
  });

  it("titles the trade window with the question, and lists each coin once for the header", () => {
    expect(sheetTitle(by("fixture-open-24h"))).toBe("Who earns more in 24h?");
    expect(sheetTitle(by("fixture-a-vs-btc-24h"))).toBe("Who gains more in 24h?");
    expect(sheetTitle(by("fixture-awaiting-24h"))).toBe("Fixture trader A in profit over 24h?");
    expect(coinsOf(all)).toEqual([...new Set(all.filter((one) => one.template === "versus_asset").map((one) => one.subjects[1]!.name))]);
    expect(coinsOf([by("fixture-a-vs-btc-24h"), by("fixture-a-vs-btc-24h")])).toEqual(["BTC"]);
    expect(coinsOf([by("fixture-open-24h")])).toEqual([]);
  });
});
