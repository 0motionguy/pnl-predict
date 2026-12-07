// @vitest-environment jsdom
import { cleanup, render, waitFor } from "@testing-library/react";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { predictFixtures } from "@/lib/predict/fixtures";

vi.mock("next/navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/navigation")>()), useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }) }));

import { HOME_PREDICT_MAX, HomePredict, homeMarkets } from "./home-predict";
import { openOrder } from "./predict-format";

/**
 * PREDICT ON HOME: the markets taking
 * picks now, as the hub's own cards in one row, the soonest to close first; nothing at all, not even the head, while
 * Predict is dark or no market takes picks.
 */
const NOW = new Date("2026-12-05T10:00:00.000Z");
const markets = predictFixtures(NOW).markets;
const HEAD = <h2 className="hm-hd">Predict</h2>;

const answer = (status: number, body: unknown) => vi.fn(async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));

// The fixtures are drawn at NOW and the row's clock (usePredictNow) ticks to Date.now() once mounted: pin Date to NOW
// so the open markets still take picks whenever this runs (only Date: the timers stay real for waitFor).
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Predict on Home", () => {
  it("keeps only the markets taking picks, in the hub's order (a trader against a coin first, then the soonest to close), at most six", () => {
    const open = markets.find((one) => one.id === "fixture-open-24h")!;
    const many = Array.from({ length: 9 }, (_, i) => ({ ...open, id: `m${i}`, closesAt: new Date(NOW.getTime() + (9 - i) * 3_600_000).toISOString() }));
    const shown = homeMarkets([...markets, ...many], NOW.getTime());
    expect(shown).toHaveLength(HOME_PREDICT_MAX);
    expect(shown.every((one) => one.status === "open" && Date.parse(one.closesAt) > NOW.getTime())).toBe(true);
    expect(shown).toEqual([...shown].sort(openOrder));
    // Every trader vs coin market taking picks comes before every pair of traders.
    const coin = shown.map((one) => one.template === "versus_asset");
    expect(coin).toEqual([...coin].sort((a, b) => Number(b) - Number(a)));
    // A closed, observing or settled market is the hub's, never Home's.
    for (const gone of ["fixture-observing-24h", "fixture-awaiting-24h", "fixture-resolved-24h", "fixture-void-24h"]) expect(shown.some((one) => one.id === gone)).toBe(false);
  });

  it("draws the hub's cards under its head, from the public list's open markets", async () => {
    const fetcher = answer(200, { readAt: NOW.toISOString(), markets });
    vi.stubGlobal("fetch", fetcher);
    const { container } = render(<HomePredict head={HEAD} />);
    await waitFor(() => expect(container.querySelector(".pd-home")).not.toBeNull());
    expect(fetcher).toHaveBeenCalledWith("/api/v2/predict/markets?filter=active", expect.objectContaining({ credentials: "same-origin" }));
    expect(container.querySelector("h2.hm-hd")?.textContent).toBe("Predict");
    const cards = container.querySelectorAll(".pd-home > li > article.pd-card");
    expect(cards.length).toBe(homeMarkets(markets, NOW.getTime()).length);
    expect(cards.length).toBeGreaterThan(0);
    // Each card trades from Home: its two keys.
    expect(cards[0]!.querySelectorAll("button.pd-pk")).toHaveLength(2);
    expect(container.querySelector(".pd-home-sub")?.textContent).toMatch(/Test dollars on Solana Devnet/);
  });

  it("draws nothing, not even its head, while Predict is dark, when the read fails, or when no market takes picks", async () => {
    for (const fetcher of [
      answer(404, { error: { code: "not_found" } }),
      vi.fn(async () => {
        throw new TypeError("offline");
      }),
      answer(200, { readAt: NOW.toISOString(), markets: markets.filter((one) => one.status !== "open") }),
    ]) {
      vi.stubGlobal("fetch", fetcher);
      const { container, unmount } = render(<HomePredict head={HEAD} />);
      await waitFor(() => expect(fetcher).toHaveBeenCalled());
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(container.innerHTML).toBe("");
      unmount();
    }
  });
});
