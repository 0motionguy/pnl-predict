import { describe, expect, it } from "vitest";

import { predictFixtures } from "@/lib/predict/fixtures";

import { leadSoFar, shareText } from "./predict-detail";
import { pickName } from "./predict-format";

const NOW = new Date("2026-12-05T10:00:00.000Z");
const markets = predictFixtures(NOW).markets;
const of = (status: string) => {
  const found = markets.find((one) => one.status === status);
  if (found === undefined) throw new Error(`no ${status} fixture`);
  return found;
};

describe("what a Predict share says, by where the market stands (never the same words in every state)", () => {
  it("open: who makes more PnL, the two traders named (player versus player); always test funds", () => {
    const market = of("open");
    const text = shareText(market);
    expect(market.template).toBe("head_to_head");
    expect(text).toBe(`Who earns more in 24 hours: ${pickName(market, "yes")} or ${pickName(market, "no")}? On PNL, devnet, test funds.`);
    expect(text).not.toContain(market.question);
    expect(text).not.toMatch(/\b(Yes|No)\b/);
  });

  it("measuring: who leads so far by the trader's name, never a read time, and that it is not final", () => {
    const market = of("observing");
    const text = shareText(market);
    expect(text).toMatch(/is ahead by \$[\d,.]+ so far\. Not final yet\./);
    expect(text).not.toMatch(/(Yes|No) leads/);
    expect(text).not.toContain("(read");
    // The side that leads follows the frozen head-to-head rule: Yes when the first trader's change is the greater.
    expect(leadSoFar(market, "UTC")).toMatch(/\(read \d\d:\d\d:\d\d UTC\)/);
  });

  it("settled: the trader who won by name and both traders' figures from the stored result", () => {
    const market = of("resolved");
    const text = shareText(market);
    expect(text.startsWith(`${pickName(market, "yes")} vs ${pickName(market, "no")}, `)).toBe(true);
    expect(text).toContain(`Settled: ${pickName(market, market.result!.side)} won (`);
    expect(text).toMatch(/ won \(.+ vs .+\)\./);
    for (const value of market.result!.values) expect(text).toContain(value.change.startsWith("-") ? "−" : "+");
  });
});
