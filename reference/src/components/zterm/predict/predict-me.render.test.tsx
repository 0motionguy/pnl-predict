// @vitest-environment jsdom
import { cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { predictFixtures } from "@/lib/predict/fixtures";
import type { PredictPosition } from "@/lib/predict/contract";

const trade = vi.hoisted(() => ({
  demo: null as null | { address: string; kind: "demo"; sign: (bytes: Uint8Array) => Promise<Uint8Array>; setAside: boolean },
  claim: vi.fn(),
  follow: vi.fn(async () => null),
}));
vi.mock("./predict-trade", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./predict-trade")>()),
  demoWallet: vi.fn(async () => trade.demo),
  claimWinnings: trade.claim,
  followPick: trade.follow,
}));

import { marketTitle, pickName } from "./predict-format";
import { MyPicks, WORDS } from "./predict-me";

/**
 * ME · MY PICKS: the
 * visitor's picks of this browser's test wallet and of the session's wallet, worded as the hub words each market, a claim
 * key on a winning pick of the test wallet only, and every figure said to be Devnet test funds.
 */
const NOW = new Date("2026-12-05T10:00:00.000Z");
const markets = predictFixtures(NOW).markets;
const by = (id: string) => markets.find((one) => one.id === id)!;
const OPEN = by("fixture-open-24h");
const WON = by("fixture-resolved-24h");
const DEMO = "Demo1111111111111111111111111111111111111111";
const OWN = "Wa222222222222222222222222222222222222222222";

const position = (market: typeof OPEN, over: Partial<PredictPosition>): PredictPosition => ({
  market: market.id, slug: market.slug, question: market.question, side: "yes", tokens: "42291000", cost: "25000000", status: "open", claimable: "0", ...over,
});
let held: Record<string, PredictPosition[] | "fail"> = {};
let marketsOk = true;
const asked = vi.fn(async (url: string, init?: RequestInit) => {
  if (url === "/api/v2/predict/positions") {
    const { wallet } = JSON.parse(String(init?.body)) as { wallet: string };
    const answer = held[wallet] ?? [];
    return answer === "fail" ? new Response("{}", { status: 503 }) : Response.json({ positions: answer });
  }
  if (url === "/api/v2/predict/markets") return marketsOk ? Response.json({ readAt: NOW.toISOString(), markets }) : new Response("{}", { status: 503 });
  return new Response("{}", { status: 404 });
});

beforeEach(() => {
  trade.demo = { address: DEMO, kind: "demo", sign: async (bytes) => bytes, setAside: false };
  held = {};
  marketsOk = true;
  vi.clearAllMocks();
  vi.stubGlobal("fetch", asked);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const rows = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(".mpk-row")];

describe("Me · My picks", () => {
  it("lists both wallets' picks as the hub words them, winners first, and says they are Devnet test funds", async () => {
    held = {
      [DEMO]: [position(OPEN, { side: "no", cost: "10000000" }), position(WON, { status: "claimable", claimable: "20400000", tokens: "20400000" })],
      [OWN]: [position(WON, { status: "claimable", claimable: "5000000", cost: "3000000" }), position(OPEN, { status: "lost" })],
    };
    const { container } = render(<MyPicks wallet={OWN} passes={false} />);
    await waitFor(() => expect(rows(container)).toHaveLength(4));
    expect(container.querySelector(".mpk-test")?.textContent).toBe(`${WORDS.test}${WORDS.testLine}`);
    const [first, second, third, fourth] = rows(container);
    // The question as the hub words it, and the side as the trader picked.
    expect(first!.querySelector(".mpk-q>b")?.textContent).toBe(marketTitle(WON));
    expect(first!.querySelector(".mpk-q>span")?.textContent).toContain(pickName(WON, "yes"));
    expect(first!.querySelector(".mpk-q")?.getAttribute("href")).toContain(`/predict/${WON.slug}`);
    // Winners first (the larger stake first), then open, then lost.
    expect(rows(container).map((one) => one.dataset.state)).toEqual(["claimable", "claimable", "open", "lost"]);
    expect(third!.querySelector(".mpk-q>span")?.textContent).toContain(pickName(OPEN, "no"));
    expect(fourth!.querySelector(".mpk-st")?.textContent).toBe("Lost");
    // The test wallet's winner claims here; the session wallet's winner opens its market, read only.
    const demoRow = rows(container).find((one) => one.textContent?.includes(WORDS.wallet.demo) && one.dataset.state === "claimable")!;
    const ownRow = rows(container).find((one) => one.textContent?.includes(WORDS.wallet.own) && one.dataset.state === "claimable")!;
    expect(within(demoRow).getByRole("button").textContent).toBe("Claim $20.40");
    expect(within(ownRow).queryByRole("button")).toBeNull();
    expect(within(ownRow).getByText(WORDS.open).getAttribute("href")).toContain(`/predict/${WON.slug}`);
    expect(second).toBeDefined();
    // The band: open picks, what is in play and what waits to be claimed, test dollars only.
    expect([...container.querySelectorAll(".ppm-figs .ppm-fig")].map((one) => one.textContent)).toEqual(["Open picks1", "In play$10.00", "To claim$25.40"]);
    // Never presented as real money: the only mention is the line that says it is not.
    expect(container.textContent?.match(/real money/g)).toEqual(["real money"]);
    expect(container.textContent).toContain("Not real money.");
  });

  it("claims a test wallet's winning pick with that wallet, and the row reads claimed", async () => {
    held = { [DEMO]: [position(WON, { status: "claimable", claimable: "20400000" })] };
    trade.claim.mockResolvedValue({ state: "booked", signature: "sig", position: null });
    const { container } = render(<MyPicks wallet={null} passes={false} />);
    const key = await waitFor(() => within(container).getByRole("button", { name: "Claim $20.40" }));
    fireEvent.click(key);
    await waitFor(() => expect(rows(container)[0]!.dataset.state).toBe("claimed"));
    expect(trade.claim).toHaveBeenCalledWith({ market: WON.id, wallet: expect.objectContaining({ address: DEMO, kind: "demo" }) }, expect.anything());
    expect(rows(container)[0]!.querySelector(".mpk-st")?.textContent).toBe("Claimed $20.40");
    expect(within(container).queryByRole("button", { name: /Claim/ })).toBeNull();
  });

  it("follows a claim kept from an earlier press, never building a second one", async () => {
    held = { [DEMO]: [position(WON, { status: "claimable", claimable: "20400000" })] };
    window.localStorage.setItem("pnl.predict.pending.v1", JSON.stringify({ [WON.id]: { kind: "claim", signature: "kept", transaction: null, tag: null, side: "yes", amount: 0, at: Date.now() } }));
    let land!: (outcome: unknown) => void;
    trade.follow.mockReturnValueOnce(new Promise((resolve) => (land = resolve)) as never);
    try {
      const { container } = render(<MyPicks wallet={null} passes={false} />);
      const key = await waitFor(() => within(container).getByRole("button", { name: WORDS.waiting }));
      expect((key as HTMLButtonElement).disabled).toBe(true);
      expect(trade.follow).toHaveBeenCalledWith(WON.id, expect.anything());
      land({ state: "booked", signature: "kept", position: null });
      await waitFor(() => expect(rows(container)[0]!.dataset.state).toBe("claimed"));
      expect(trade.claim).not.toHaveBeenCalled();
    } finally {
      window.localStorage.removeItem("pnl.predict.pending.v1");
    }
  });

  it("a claim that did not go through says so and keeps the key", async () => {
    held = { [DEMO]: [position(WON, { status: "claimable", claimable: "20400000" })] };
    trade.claim.mockResolvedValue({ state: "failed", signature: "sig" });
    const { container } = render(<MyPicks wallet={null} passes={false} />);
    fireEvent.click(await waitFor(() => within(container).getByRole("button", { name: "Claim $20.40" })));
    await waitFor(() => expect(container.querySelector(".mpk-said")?.textContent).toBe(WORDS.failed));
    expect(within(container).getByRole("button", { name: "Claim $20.40" })).toBeTruthy();
  });

  it("with no pick anywhere, one plain line and the way to Predict", async () => {
    trade.demo = null;
    const { container } = render(<MyPicks wallet={null} passes={false} />);
    await waitFor(() => expect(container.querySelector(".mpk-none")).not.toBeNull());
    expect(container.querySelector(".mpk-none")?.textContent).toBe(`${WORDS.none}${WORDS.go}`);
    expect(within(container).getByText(WORDS.go).getAttribute("href")).toContain("/predict");
    // Nothing was asked for a wallet nobody holds.
    expect(asked).not.toHaveBeenCalled();
  });

  it("a session wallet that is no Solana address is never sent", async () => {
    render(<MyPicks wallet="0xabc123" passes={false} />);
    await waitFor(() => expect(asked).toHaveBeenCalled());
    const wallets = asked.mock.calls.filter(([url]) => url === "/api/v2/predict/positions").map(([, init]) => JSON.parse(String(init?.body)).wallet);
    expect(wallets).toEqual([DEMO]);
  });

  it("a read that failed says so with Try again, never 'no picks'; one failed wallet is named over the other's picks", async () => {
    held = { [DEMO]: "fail", [OWN]: "fail" };
    const { container, unmount } = render(<MyPicks wallet={OWN} passes={false} />);
    await waitFor(() => expect(container.textContent).toContain(WORDS.unread));
    expect(within(container).getByRole("button", { name: WORDS.retry })).toBeTruthy();
    expect(container.textContent).not.toContain(WORDS.none);
    unmount();
    held = { [DEMO]: [position(OPEN, {})], [OWN]: "fail" };
    const again = render(<MyPicks wallet={OWN} passes={false} />);
    await waitFor(() => expect(rows(again.container)).toHaveLength(1));
    expect(again.container.textContent).toContain(WORDS.partUnread.own);
  });

  it("the market list missing, a pick keeps its stored question and plain Yes or No", async () => {
    marketsOk = false;
    held = { [DEMO]: [position(OPEN, { side: "no" })] };
    const { container } = render(<MyPicks wallet={null} passes={false} />);
    await waitFor(() => expect(rows(container)).toHaveLength(1));
    expect(rows(container)[0]!.querySelector(".mpk-q>b")?.textContent).toBe(OPEN.question);
    expect(rows(container)[0]!.querySelector(".mpk-q>span>i")?.textContent).toBe("No");
  });

  it("stands beside the pass tabs while Player Pass reads, alone without them", async () => {
    const on = render(<MyPicks wallet={null} passes />);
    expect([...on.container.querySelectorAll(".ppm-seg>a")].map((one) => one.textContent)).toEqual(["Passes", "My pass", "My picks"]);
    expect(on.container.querySelector(".ppm-seg>a.on")?.textContent).toBe("My picks");
    on.unmount();
    const off = render(<MyPicks wallet={null} passes={false} />);
    expect([...off.container.querySelectorAll(".ppm-seg>a")].map((one) => one.textContent)).toEqual(["My picks"]);
  });

  it("every class it wears is its own or the app's named one: no bare word", async () => {
    held = { [DEMO]: [position(WON, { status: "claimable", claimable: "20400000" }), position(OPEN, {})] };
    const { container } = render(<MyPicks wallet={null} passes />);
    await waitFor(() => expect(rows(container)).toHaveLength(2));
    const classes = new Set([...container.querySelectorAll("[class]")].flatMap((one) => [...one.classList]));
    for (const one of classes) expect(one).toMatch(/^(mpk$|mpk-|ppm|pk-|dim$|on$)/);
  });
});
