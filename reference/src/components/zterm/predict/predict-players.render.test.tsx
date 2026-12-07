// @vitest-environment jsdom
import { cleanup, render, within } from "@testing-library/react";

import { afterEach, describe, expect, it } from "vitest";

import { predictFixtures } from "@/lib/predict/fixtures";
import type { PerpMarketCandles } from "@/lib/perps/market-candles";

import { Players } from "./predict-players";
import { sampleForm } from "./predict-sample";

/**
 * THE PLAYERS ON A MARKET'S PAGE (a trader against BTC shows a BTC chart): one panel a side, a trader's PnL, open book and trades, a coin's
 * price, day and candles; nothing at all for a side with nothing stored.
 */

const NOW = new Date("2026-12-06T09:00:00.000Z");
const markets = predictFixtures(NOW).markets;
const vsBtc = markets.find((one) => one.slug === "fixture-a-vs-btc-24h")!;
const vsTrader = markets.find((one) => one.slug === "fixture-a-vs-b-24h")!;
const form = sampleForm(markets, NOW.getTime());

afterEach(cleanup);

describe("the players", () => {
  it("draws the trader's figures and the coin's candles on a trader against BTC", () => {
    const bars = Array.from({ length: 12 }, (_, i) => ({ start_at: new Date(NOW.getTime() - (12 - i) * 300_000).toISOString(), open: "89000", high: "89100", low: "88900", close: i % 2 ? "89050" : "88950" }));
    const candles = { bars, current: null } as unknown as PerpMarketCandles;
    const { getByRole } = render(<Players market={vsBtc} form={form} candles={candles} />);
    const section = getByRole("region", { name: "The players" });
    const trader = within(section).getByRole("article", { name: vsBtc.subjects[0]!.name });
    // A market judged on the account's return leads with that return.
    expect(within(trader).getAllByText(/^(24h return|24h PnL|7d PnL|30d PnL|Open PnL)$/).map((one) => one.textContent)).toEqual(["24h return", "24h PnL", "7d PnL", "30d PnL", "Open PnL"]);
    expect(within(trader).getByRole("table", { name: "Open positions" })).toBeTruthy();
    expect(within(trader).getByRole("table", { name: "Latest trades" })).toBeTruthy();
    const coin = within(section).getByRole("article", { name: "BTC" });
    const chart = within(coin).getByRole("img", { name: /Five-minute candles/ });
    expect(chart.querySelectorAll("rect")).toHaveLength(12);
  });

  it("falls back to the stored price line when the coin has no candles", () => {
    const { getByRole } = render(<Players market={vsBtc} form={form} candles={null} />);
    expect(within(getByRole("article", { name: "BTC" })).getByRole("img", { name: "Price over the last day" }).querySelector("polyline")).toBeTruthy();
  });

  it("shows both traders' PnL on a trader against a trader, and nothing when nothing is stored", () => {
    const { getByRole, unmount } = render(<Players market={vsTrader} form={form} candles={null} />);
    expect(within(getByRole("region", { name: "The players" })).getAllByRole("article")).toHaveLength(2);
    expect(within(getByRole("region", { name: "The players" })).queryByText("24h return")).toBeNull();
    unmount();
    const { container } = render(<Players market={vsTrader} form={{}} candles={null} />);
    expect(container.innerHTML).toBe("");
  });
});
