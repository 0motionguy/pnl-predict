// @vitest-environment jsdom
import { cleanup, render, within } from "@testing-library/react";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { PredictTraderSubject } from "@/lib/predict/contract";
import { predictFixtures } from "@/lib/predict/fixtures";

vi.mock("next/navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/navigation")>()), useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("@/lib/observability/posthog/track", () => ({ track: vi.fn() }));

import { PredictDetail } from "./predict-detail";
import { pickName, versusQuestion } from "./predict-format";

/**
 * THE MARKET PAGE OPENS ON THE HUB'S OWN CARD:
 * the same faces, race, keys and trade window as on the hub, its title the page's one heading; the details after it for
 * whoever clicked to know more. While picks are open the card's keys are the one way to trade; once they close the ticket
 * stands under the card, for what this browser holds and the claim.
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

describe("the market page", () => {
  it("opens on the hub's card across its head, with its two keys and one plain question; no chips, no VS strip; the ticket in the rail", () => {
    // A served market (no sample label): the fixture's own `fixture` flag taken off.
    const market = { ...by("fixture-open-24h") };
    delete market.fixture;
    const { container } = render(<PredictDetail market={market} readAt={NOW.toISOString()} history={[]} />);
    // The match heads the page, the card's own keys the way to pick, one sentence under it saying what is measured.
    const card = container.querySelector(".pd-mk-head > article.pd-card");
    expect(card).not.toBeNull();
    // The card's title is the page's one heading, and no link to the page it stands on.
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(card!.querySelector("h1.pd-card-h .pd-card-t")?.textContent).toBe(`${pickName(market, "yes")} vs ${pickName(market, "no")}`);
    expect(card!.querySelector("a.pd-card-h, .pd-info")).toBeNull();
    // The ticket in the rail is the page's one place to pick (never two keys far apart in the head and again in the
    // ticket): the head card draws none.
    expect(card!.querySelectorAll("button.pd-pk")).toHaveLength(0);
    // Nothing stacked above the fold draws the pair again.
    for (const gone of [".pd-chips", ".pd-mt", ".pd-q", ".pd-duel", ".pd-dvs", ".pd-price .pd-odds"]) expect([gone, container.querySelector(gone)]).toEqual([gone, null]);
    // The ticket stands first in the rail while picks are open, beside the card's keys, always visible.
    expect(container.querySelector(".pd-aside > .pd-tk:first-child")).not.toBeNull();
    // One plain line says what the money is, as on the hub.
    expect(container.querySelector(".pd-mk > .pd-sub")?.textContent).toBe("Test dollars on Solana Devnet");
    expect(container.querySelector(".pd-mk-head > .pd-what")?.textContent).toBe(versusQuestion(market));
    // The details follow the card, for whoever wants them.
    const details = container.querySelector<HTMLElement>(".pd-cols")!;
    expect(within(details).getByText("How it settles")).toBeTruthy();
    expect(card!.compareDocumentPosition(details) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it("wears the card's design under the card: no old panel, the moments in one line, the rules and readings in one fold", () => {
    const market = { ...by("fixture-resolved-24h") };
    delete market.fixture;
    const { container } = render(<PredictDetail market={market} readAt={NOW.toISOString()} history={[]} />);
    const main = container.querySelector<HTMLElement>(".pd-main")!;
    // Every block is the card's surface; none of the old mono-caps panels or the five-column timeline.
    expect(main.querySelector(".pd-pan, .pd-tl, .pk-lab")).toBeNull();
    expect([...main.children].every((one) => one.classList.contains("pd-blk"))).toBe(true);
    // Beside them: one line of moments, its clock named once.
    const side = container.querySelector<HTMLElement>(".pd-aside")!;
    const moments = side.querySelector(".pd-when")!.textContent!;
    expect(moments).toMatch(/^Raced .+ to .+ \S+$/);
    expect(moments.match(/UTC|GMT/g)?.length ?? 0).toBeLessThanOrEqual(1);
    // The result is one sentence; its figures sit in the one fold with the rules and the readings, closed.
    // The winner by name, then the two final figures, the winner's first (never a page headed "C makes more").
    expect(main.querySelector(".pd-res .pd-won > b")?.textContent).toBe(`${pickName(market, "yes")} won`);
    expect(main.querySelector(".pd-res .pd-won-f")?.textContent).toBe("+$2.5k vs +$1.2k");
    const folds = side.querySelectorAll("details");
    expect(folds).toHaveLength(1);
    expect(folds[0]!.open).toBe(false);
    expect(folds[0]!.querySelector(".pd-rt")).not.toBeNull();
    expect(folds[0]!.querySelector(".pd-rd")).not.toBeNull();
    // Share is its keys, no sentence.
    expect(side.querySelector(".pd-share p")).toBeNull();
    expect(side.querySelectorAll(".pd-share .pk-bt")).toHaveLength(3);
  });

  it("stands no box for a chart that draws nothing, and one for a chart that does", () => {
    const market = by("fixture-open-24h");
    const t = NOW.getTime();
    const flat = [0, 1, 2].map((i) => ({ at: new Date(t - (3 - i) * 60_000).toISOString(), yes: 0.5 }));
    for (const history of [[], flat.slice(0, 1), flat]) {
      const { container, unmount } = render(<PredictDetail market={market} readAt={NOW.toISOString()} history={history} />);
      expect(container.querySelector(".pd-price")).toBeNull();
      unmount();
    }
    const moved = flat.map((one, i) => ({ ...one, yes: 0.5 + i * 0.04 }));
    const { container } = render(<PredictDetail market={market} readAt={NOW.toISOString()} history={moved} />);
    expect(container.querySelector(".pd-price figure.pd-chart")).not.toBeNull();
  });

  it("says a one-trader market's rule without a clock of its own, in the page's words", () => {
    const market = by("fixture-awaiting-24h");
    const { container } = render(<PredictDetail market={market} readAt={NOW.toISOString()} history={[]} />);
    const rule = container.querySelector(".pd-rule")!.textContent!;
    expect(rule).toMatch(/^Pays .+ if .+ all-time Hyperliquid perps PnL .+ over the .+ after picks close; .+ otherwise, a tie included\.$/);
    expect(rule).not.toMatch(/UTC|GMT|\d\d:\d\d/);
  });

  it("stands the ticket first beside the details once picks close: what this browser holds, and the claim", () => {
    const market = by("fixture-observing-24h");
    const { container } = render(<PredictDetail market={market} readAt={NOW.toISOString()} history={[]} />);
    const aside = container.querySelector(".pd-aside")!;
    expect([...aside.children].map((one) => one.className.split(" ")[0])).toEqual(["pd-tk", "pd-blk", "pd-blk"]);
    // The card's keys say the sides; nothing on it trades after the close.
    expect(container.querySelectorAll(".pd-mk-head button.pd-pk")).toHaveLength(0);
  });

  it("says a sample market is one, beside the money line", () => {
    const market = { ...by("fixture-open-24h"), fixture: true as const };
    const { container } = render(<PredictDetail market={market} readAt={NOW.toISOString()} history={[]} />);
    expect(container.querySelector(".pd-mk > .pd-sub .pd-fx")?.textContent).toBe("Sample data");
  });

  // A five-way market must not become a Yes/No on one trader on its page, nor ask another question than the hub's card.
  it("heads a field's option page with the whole field, the hub's question, a key on every row and this option marked", () => {
    const base = by("fixture-open-24h");
    const subjects: PredictTraderSubject[] = [0, 1, 2].map((i) => ({ kind: "trader", key: `hl:0x${String(i).repeat(40)}`, name: `Trader ${i}`, handle: `t${i}`, face: null, page: null }));
    const group = { key: "top3", title: "Who tops the board in 24h?" };
    const options = subjects.map((one, i) => ({ ...base, id: `opt-${i}`, slug: `top3-${i}`, template: "field" as const, subjects, group, rules: { ...base.rules, pick: one.key, comparator: "pick_gt_field" as const } }));
    const { container } = render(<PredictDetail market={options[1]!} readAt={NOW.toISOString()} history={[]} options={options} />);
    expect(container.querySelectorAll("h1")).toHaveLength(1);
    expect(container.querySelector(".pd-mk-head h1 .pd-card-t")?.textContent).toBe("Who tops the board in 24h?");
    const rows = [...container.querySelectorAll<HTMLElement>(".pd-mk-head .pd-grp-o")];
    expect(rows).toHaveLength(3);
    expect(rows.map((one) => one.querySelectorAll("button.pd-pk").length)).toEqual([1, 1, 1]);
    expect(rows.filter((one) => one.getAttribute("aria-current") === "page").map((one) => one.querySelector(".pd-grp-n b")?.textContent)).toEqual(["@t1"]);
  });
});
