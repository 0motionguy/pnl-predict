// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { predictFixtures } from "@/lib/predict/fixtures";

vi.mock("next/navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/navigation")>()), useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }) }));

import { pickName } from "./predict-format";
import { MarketCard } from "./predict-hub";
import { sawPrice } from "./predict-live";

/**
 * THE CARD IS THE TRADING SURFACE, PLAYER VERSUS PLAYER: who wins, who will make more money. A head-to-head card asks one short question, which opens its details; each trader's chance in their colour; one key per
 * trader, named for them, which opens the trade window on that trader: Buy or Sell, the amount, one key.
 */
const NOW = new Date("2026-12-05T10:00:00.000Z");
const markets = predictFixtures(NOW).markets;
const by = (id: string) => {
  const found = markets.find((one) => one.id === id);
  if (found === undefined) throw new Error(`no fixture ${id}`);
  return found;
};

// The fixtures are drawn at NOW, and the card's clock (usePredictNow) ticks to Date.now() once mounted: pin Date to
// NOW so the open market is still taking picks whenever this runs (only Date: the timers stay real for waitFor).
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("a market card, player versus player", () => {
  it("asks one short question, gives each trader a chance and a key named for them, and one line of time", () => {
    const market = by("fixture-open-24h");
    const { container } = render(<MarketCard market={market} now={NOW.getTime()} />);
    expect(container.querySelector("article")?.getAttribute("aria-label")).toBe(`${pickName(market, "yes")} vs ${pickName(market, "no")}`);
    // The title names the pair (the page's header asks the question once; nine identical titles would read as
    // generated), and it is the way to the details: the only link on the card.
    expect(container.querySelector(".pd-card-t")?.textContent).toBe(`${pickName(market, "yes")} vs ${pickName(market, "no")}`);
    const links = within(container).getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]!.getAttribute("aria-label")).toMatch(/^Details: /);
    expect(links[0]!.getAttribute("href")).toContain(`/predict/${market.slug}`);
    // The two traders are the keys, in the order of their chances, never Yes and No.
    const keys = [...container.querySelectorAll<HTMLButtonElement>("button.pd-pk")];
    expect(keys.map((one) => one.querySelector(".pd-pk-n")?.textContent)).toEqual([pickName(market, "yes"), pickName(market, "no")]);
    expect(keys.map((one) => one.dataset.side)).toEqual(["yes", "no"]);
    expect(container.textContent).not.toMatch(/\b(Yes|No|VS)\b/);
    // Each trader's chance in per cent; the two add up to a hundred.
    const chances = [...container.querySelectorAll(".pd-cr .pd-pc")].map((one) => one.textContent ?? "");
    for (const one of chances) expect(one).toMatch(/^\d{1,2}%$/);
    const sum = chances.reduce((all, one) => all + Number(one.replace("%", "")), 0);
    expect(sum).toBeGreaterThanOrEqual(99);
    expect(sum).toBeLessThanOrEqual(101);
    // One line of time under the keys, in a sentence that says the window (no window chip, no dot).
    expect(container.querySelector(".pd-card-f .pd-ph")?.textContent).toMatch(/^24h race · picks close in \d+h \d\dm$/);
    expect(container.querySelector(".pd-win-w")).toBeNull();
    // Each trader's face stands over their chance; a duel draws no split line (that is the one-trader card's).
    expect(container.querySelectorAll(".pd-cs > .fx-face")).toHaveLength(2);
    expect(container.querySelector(".pd-split")).toBeNull();
  });

  it("a key opens the trade window on that trader, with Buy and Sell and one key to act", async () => {
    const market = by("fixture-open-24h");
    const { container } = render(
      <div className="zt">
        <MarketCard market={market} now={NOW.getTime()} />
      </div>,
    );
    const second = container.querySelectorAll<HTMLButtonElement>("button.pd-pk")[1]!;
    fireEvent.pointerEnter(second);
    fireEvent.click(second);
    const window = await waitFor(() => {
      const found = document.querySelector<HTMLElement>(".shr-host .pd-tk");
      if (found === null) throw new Error("the trade window is not open");
      return found;
    });
    // A visitor who holds nothing here meets no Buy | Sell row: the sheet opens on the two traders.
    expect(within(window).queryByRole("button", { name: "Sell" })).toBeNull();
    expect(window.querySelector(".pd-mode")).toBeNull();
    // Opened on the trader that was pressed. A sample market quotes but never trades, and its go key says so instead of
    // standing grey; a live market's go key names the trader (the market page's test, with no fixture mark).
    expect(market.fixture).toBe(true);
    expect(window.querySelector(".pd-go")?.textContent).toBe("Sample market: no trading");
    expect(window.querySelector(".pd-sb[aria-pressed=true]")?.getAttribute("data-side")).toBe("no");
    // The amount is typed or picked: $10 to start, four keys.
    expect(within(window).getByRole("textbox", { name: "Amount in test dollars" })).toHaveProperty("value", "10");
    expect([...window.querySelectorAll(".pd-keys > button")].map((one) => one.textContent)).toEqual(["$5", "$10", "$25", "$50"]);
    // The window is titled by the market's question, once (ref 3's "Match Winner" slot).
    expect(document.querySelector(".shr-host .win-name")?.textContent).toBe("Who earns more in 24h?");
    // Under the amount, once, what the money is; one line of a fixed height between the amount and the key.
    expect(window.querySelector(".pd-tf")?.textContent).toBe("sample market");
    expect(window.querySelectorAll(".pd-slot")).toHaveLength(1);
    expect(window.querySelector(".pd-fine")).toBeNull();
    // While it is open, the terminal behind it is marked, so a phone's tab bar steps aside (zterm-ui-predict.css `pd-sheet`).
    await waitFor(() => expect(container.closest(".pd-sheet") ?? document.querySelector(".pd-sheet")).not.toBeNull());
  });

  it("a live price this browser read shows on the card at once; an older one never covers the stored reading", () => {
    const market = { ...by("fixture-open-24h"), id: "fixture-live-price" };
    const readAt = Date.parse(market.price!.readAt);
    const { container } = render(<MarketCard market={market} now={NOW.getTime()} />);
    const keys = () => [...container.querySelectorAll(".pd-cr .pd-pc")].map((one) => one.textContent);
    const stored = keys();
    // A quote read before the stored reading: the stored one stands.
    act(() => sawPrice(market.id, 0.9, readAt - 1_000));
    expect(keys()).toEqual(stored);
    // The window's quote, read after it: every key of the market shows it, and so does the odds line.
    act(() => sawPrice(market.id, 0.62, readAt + 1_000));
    expect(keys()).toEqual(["62%", "38%"]);
    // Out-of-range or broken figures are never kept.
    act(() => sawPrice(market.id, Number.NaN, readAt + 2_000));
    act(() => sawPrice(market.id, 1.4, readAt + 3_000));
    expect(keys()).toEqual(["62%", "38%"]);
  });

  it("a settled card is not a key: it names the winner and dims the other", () => {
    const market = by("fixture-resolved-24h");
    const { container } = render(<MarketCard market={market} now={NOW.getTime()} />);
    expect(container.querySelector("button.pd-pk")).toBeNull();
    const won = market.result!.side;
    const winner = container.querySelector<HTMLElement>(`.pd-pk[data-side="${won}"]`)!;
    expect(winner.dataset.won).toBe("won");
    expect(winner.querySelector(".pd-pk-c")?.textContent).toBe("Won");
    expect(container.querySelector<HTMLElement>(`.pd-pk[data-side="${won === "yes" ? "no" : "yes"}"]`)?.dataset.won).toBe("lost");
  });

  it("a settled card draws the figures its decision stored, without its readings, so the hub and the page agree", () => {
    const market = by("fixture-resolved-24h");
    // The hub's list carries no readings for a settled market: the decision alone draws the card.
    const { container } = render(<MarketCard market={{ ...market, readings: [] }} now={NOW.getTime()} />);
    const figures = [...container.querySelectorAll<HTMLElement>(".pd-cr .pd-pc")];
    expect(figures.map((one) => one.textContent)).toEqual(["+$2.5k", "+$1.2k"]);
    // Each figure says how long it is, so the sheet can fit it to its half of the card; the loser dims, no race is drawn.
    expect(figures.map((one) => one.style.getPropertyValue("--n"))).toEqual(["6", "6"]);
    expect(container.querySelector<HTMLElement>('.pd-cs[data-side="no"]')?.dataset.won).toBe("lost");
    expect(container.querySelector(".pd-race")).toBeNull();
    cleanup();
    // The page's read, with every reading, draws the same.
    const page = render(<MarketCard market={market} now={NOW.getTime()} own />);
    expect([...page.container.querySelectorAll(".pd-cr .pd-pc")].map((one) => one.textContent)).toEqual(["+$2.5k", "+$1.2k"]);
    expect(page.container.querySelector(".pd-race")).toBeNull();
    cleanup();
    // A trader vs a coin ends on returns: "A trader losing 2% beats BTC losing 7%".
    const vs = render(<MarketCard market={by("fixture-a-vs-btc-settled")} now={NOW.getTime()} />);
    expect([...vs.container.querySelectorAll(".pd-cr .pd-pc")].map((one) => one.textContent)).toEqual(["−2.00%", "−7.00%"]);
  });

  it("while the race runs each figure wears its sign's colour, the side is its face's ring, and the side behind dims", () => {
    const market = by("fixture-observing-24h");
    const { container } = render(<MarketCard market={market} now={NOW.getTime()} />);
    const slots = [...container.querySelectorAll<HTMLElement>(".pd-cr > .pd-cs")];
    expect(slots.map((one) => one.dataset.lead)).toEqual(["lead", "trail"]);
    // As everywhere on PNL: a gain green, a loss red, whichever side it stands on.
    for (const figure of container.querySelectorAll<HTMLElement>(".pd-cr .pd-pc")) {
      const text = figure.textContent ?? "";
      expect([text, figure.dataset.sign]).toEqual([text, text.startsWith("+") ? "up" : text.startsWith("−") ? "dn" : undefined]);
    }
    expect(container.querySelector(".pd-race")).not.toBeNull();
  });

  it("a settled one-trader card puts the winning side's word where its chance stood, once", () => {
    const market = { ...by("fixture-awaiting-24h"), status: "resolved" as const, result: { side: "no" as const, decidedAt: NOW.toISOString(), evidenceVersion: 1, values: [], signature: null } };
    const { container } = render(<MarketCard market={market} now={NOW.getTime()} />);
    const won = container.querySelector<HTMLElement>('.pd-cs[data-side="no"]')!;
    expect(won.querySelector(".pd-pc")?.textContent).toBe(pickName(market, "no"));
    expect(won.querySelector(".pd-cs-w")).toBeNull();
    expect(container.querySelector('.pd-cs[data-side="yes"] .pd-cs-w')?.textContent).toBe(pickName(market, "yes"));
    expect(container.textContent).not.toMatch(/Won\s*(No|Yes)/);
  });

  it("a void card shows no price on either trader and no reason line: nothing is paid out", () => {
    const market = by("fixture-void-24h");
    const { container } = render(<MarketCard market={market} now={NOW.getTime()} />);
    expect(container.querySelector(".pd-card-f .pd-ph")?.textContent).toBe("Void");
    expect([...container.querySelectorAll(".pd-cr .pd-pc")].map((one) => one.textContent)).toEqual(["", ""]);
    expect(container.querySelector("button.pd-pk")).toBeNull();
  });

  it("a market about one trader asks its short question beside the trader's face, with its Yes and No", () => {
    const market = by("fixture-awaiting-24h");
    const { container } = render(<MarketCard market={market} now={NOW.getTime()} />);
    expect(container.querySelector(".pd-card-t")?.textContent).toBe("Fixture trader A in profit over 24h?");
    expect(container.querySelector(".pd-card-h > .fx-face")).not.toBeNull();
    expect([...container.querySelectorAll(".pd-pk-n")].map((one) => one.textContent)).toEqual([pickName(market, "yes"), pickName(market, "no")]);
  });

  it("this browser's pick is the solid key with a tick, and the other key dims", () => {
    const market = by("fixture-open-24h");
    const { container } = render(<MarketCard market={market} now={NOW.getTime()} mine="no" />);
    expect(container.querySelector(".pd-pks")?.getAttribute("data-picked")).toBe("no");
    const picked = container.querySelector<HTMLButtonElement>('button.pd-pk[data-side="no"]')!;
    expect(picked.dataset.mine).toBe("");
    expect(picked.querySelector(".pd-pk-ok")).not.toBeNull();
    expect(picked.getAttribute("aria-label")).toBe(`Your pick: ${pickName(market, "no")}. Add to it or sell`);
    expect(container.querySelector('button.pd-pk[data-side="yes"] .pd-pk-ok')).toBeNull();
    expect(container.textContent).not.toMatch(/You picked/);
  });

  it("a trader vs a coin is player versus player too: the trader and the coin are the keys", () => {
    const market = by("fixture-a-vs-btc-24h");
    const { container } = render(<MarketCard market={market} now={NOW.getTime()} />);
    expect(container.querySelector(".pd-card-t")?.textContent).toBe("Fixture trader A vs BTC");
    const keys = [...container.querySelectorAll<HTMLButtonElement>("button.pd-pk")];
    expect(keys.map((one) => one.querySelector(".pd-pk-n")?.textContent)).toEqual(["Fixture trader A", "BTC"]);
    expect(container.textContent).not.toMatch(/\b(Yes|No|VS)\b/);
    expect([...container.querySelectorAll(".pd-cr .pd-pc")].map((one) => one.textContent)).toEqual(["46%", "54%"]);
  });
});

