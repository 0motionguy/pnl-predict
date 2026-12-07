// @vitest-environment jsdom
import { readFileSync } from "node:fs";

import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WalletSessionProvider } from "@/components/network/WalletSessionContext";
import { predictFixtures } from "@/lib/predict/fixtures";

vi.mock("next/navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/navigation")>()), useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("@/lib/observability/posthog/track", () => ({ track: vi.fn() }));

import { PackProvider } from "../pack";
import { PredictTicket } from "./predict-ticket";

/**
 * WHO SIGNS, ON THE TICKET: one chip under the amount names
 * the wallet that signs; a signed-in visitor with a Solana wallet signs with it by default and has a plain switch to the demo
 * wallet; a visitor with no session meets the demo wallet as before, and no switch.
 */
const NOW = new Date("2026-12-05T10:00:00.000Z");
const SOL = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const open = () => {
  const market = { ...predictFixtures(NOW).markets.find((one) => one.id === "fixture-open-24h")! };
  delete market.fixture;
  return market;
};

/** Every Predict read answers "switched off": the ticket draws, no quote stands, nothing trades. The calls are kept. */
let calls: { path: string; body: Record<string, unknown> }[] = [];
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  window.localStorage.clear();
  calls = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ path: String(url).replace("/api/v2/predict/", ""), body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return new Response(JSON.stringify({ error: { code: "predict", predict: "switched_off" } }), { status: 503, headers: { "content-type": "application/json" } });
    }),
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

const session = (signedIn: boolean, wallet: string | null) =>
  function Session({ children }: { children: ReactNode }) {
    return (
      <WalletSessionProvider signedIn={signedIn} handle={signedIn ? "visitor" : null}>
        <PackProvider pack={null} wallet={wallet}>{children}</PackProvider>
      </WalletSessionProvider>
    );
  };

const chip = (root: HTMLElement) => root.querySelector<HTMLElement>(".pd-tk .pd-signer");

describe("the ticket's signer chip", () => {
  it("signed out: the demo wallet as before, and no switch", () => {
    const { container } = render(<PredictTicket market={open()} now={NOW.getTime()} />, { wrapper: session(false, null) });
    expect(chip(container)?.getAttribute("data-who")).toBe("demo");
    expect(chip(container)?.textContent).toBe("Demo wallet · Devnet test funds");
    expect(container.querySelector(".pd-signer-sw")).toBeNull();
  });

  it("signed in with a Solana wallet: your wallet by default, its holding read, and a plain switch to the demo wallet and back", async () => {
    const { container } = render(<PredictTicket market={open()} now={NOW.getTime()} />, { wrapper: session(true, SOL) });
    expect(chip(container)?.getAttribute("data-who")).toBe("own");
    expect(chip(container)?.querySelector("span")?.textContent).toBe("Your wallet · Devnet test funds");
    // The positions read asks after the visitor's own wallet, never a demo wallet (none is made by a read).
    await waitFor(() => expect(calls.filter((one) => one.path === "positions").map((one) => one.body.wallet)).toContain(SOL));
    expect(window.localStorage.getItem("pnl.predict.demo.v1")).toBeNull();

    const toDemo = container.querySelector<HTMLButtonElement>(".pd-signer-sw")!;
    expect(toDemo.textContent).toBe("Use demo wallet");
    fireEvent.click(toDemo);
    expect(chip(container)?.getAttribute("data-who")).toBe("demo");
    expect(chip(container)?.querySelector("span")?.textContent).toBe("Demo wallet · Devnet test funds");
    expect(window.localStorage.getItem("pnl.predict.signer.v1")).toBe("demo");

    const back = container.querySelector<HTMLButtonElement>(".pd-signer-sw")!;
    expect(back.textContent).toBe("Use your wallet");
    fireEvent.click(back);
    expect(chip(container)?.getAttribute("data-who")).toBe("own");
  });

  it("signed in without a Solana wallet: the demo wallet, and no switch", () => {
    const { container } = render(<PredictTicket market={open()} now={NOW.getTime()} />, { wrapper: session(true, "0x00000000000000000000000000000000000000a1") });
    expect(chip(container)?.getAttribute("data-who")).toBe("demo");
    expect(container.querySelector(".pd-signer-sw")).toBeNull();
  });

  it("the switch is pressed at 44 px on a phone (13 px drawn, 15 px over and under), and its class is its own", () => {
    const sheet = readFileSync("src/styles/zterm-ui-predict.css", "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    expect(sheet).toContain("@media (max-width:759px){.zt .pd-signer-sw::after{content:\"\";position:absolute;inset:-15px -8px}}");
    expect(sheet).toContain(".zt .pd-signer-sw{position:relative;");
    expect(sheet.match(/\.zt \.pd-signer\{/g)).toHaveLength(1);
  });

  it("a switch kept from an earlier visit holds: the demo wallet signs until the visitor switches back", () => {
    window.localStorage.setItem("pnl.predict.signer.v1", "demo");
    const { container } = render(<PredictTicket market={open()} now={NOW.getTime()} />, { wrapper: session(true, SOL) });
    expect(chip(container)?.getAttribute("data-who")).toBe("demo");
    expect(container.querySelector(".pd-signer-sw")?.textContent).toBe("Use your wallet");
  });
});
