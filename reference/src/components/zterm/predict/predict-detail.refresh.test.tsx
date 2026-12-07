// @vitest-environment jsdom
import { act, cleanup, render } from "@testing-library/react";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { predictFixtures } from "@/lib/predict/fixtures";

const refresh = vi.hoisted(() => vi.fn());
vi.mock("next/navigation", async (importOriginal) => ({ ...(await importOriginal<typeof import("next/navigation")>()), useRouter: () => ({ refresh, push: vi.fn(), replace: vi.fn(), prefetch: vi.fn() }) }));
vi.mock("@/lib/observability/posthog/track", () => ({ track: vi.fn() }));

import { PredictDetail } from "./predict-detail";

/**
 * THE MARKET PAGE READS ITS STORED STATE AGAIN EVERY 30 S ONLY WHILE SOMEONE LOOKS AT IT. A tab left in the background
 * would ask the server for the whole page twice a minute, for as long as it stayed open; it asks nothing, and reads once
 * when the visitor comes back.
 */

const NOW = new Date("2026-12-05T10:00:00.000Z");
const served = () => {
  const market = { ...predictFixtures(NOW).markets.find((one) => one.id === "fixture-open-24h")! };
  delete market.fixture;
  return market;
};
let state: DocumentVisibilityState = "visible";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(NOW);
  state = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
  refresh.mockClear();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const turn = (to: DocumentVisibilityState) => {
  state = to;
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
};

describe("the market page's 30 s read", () => {
  it("reads every 30 s while the tab is shown", () => {
    render(<PredictDetail market={served()} readAt={NOW.toISOString()} history={[]} />);
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(refresh).toHaveBeenCalledTimes(1);
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("asks nothing while the tab is hidden, and reads once when it is shown again", () => {
    render(<PredictDetail market={served()} readAt={NOW.toISOString()} history={[]} />);
    turn("hidden");
    act(() => {
      vi.advanceTimersByTime(5 * 60_000);
    });
    expect(refresh).not.toHaveBeenCalled();
    turn("visible");
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("stops when the page goes away", () => {
    const { unmount } = render(<PredictDetail market={served()} readAt={NOW.toISOString()} history={[]} />);
    unmount();
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    turn("visible");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("never reads again for a settled market", () => {
    const market = { ...served(), status: "resolved" as const };
    render(<PredictDetail market={market} readAt={NOW.toISOString()} history={[]} />);
    act(() => {
      vi.advanceTimersByTime(60_000);
    });
    turn("visible");
    expect(refresh).not.toHaveBeenCalled();
  });
});
