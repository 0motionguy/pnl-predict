"use client";

import { useEffect, useState, useSyncExternalStore } from "react";

/**
 * The clock Predict's countdowns run on. The first render (on the server and in the browser's hydration alike) stands
 * at the page's own read time, so both draw the same words; after that the browser's clock ticks once a second, and
 * not at all while the tab is hidden.
 */
export function usePredictNow(readAt: string, everyMs = 1_000): number {
  const [now, setNow] = useState(() => Date.parse(readAt));
  useEffect(() => {
    const tick = () => {
      if (document.visibilityState !== "hidden") setNow(Date.now());
    };
    tick();
    const timer = setInterval(tick, everyMs);
    document.addEventListener("visibilitychange", tick);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [everyMs]);
  return now;
}

/**
 * The clock Predict prints times on. The first render (server and hydration) prints UTC, so both draw the same words
 * whatever zone the server and the visitor are in; after mounting, the visitor's own zone. `undefined` = the visitor's
 * own zone, as the formatters take it.
 */
export function usePredictZone(): string | undefined {
  // The server's snapshot (and hydration's) is UTC; the browser's after that is its own zone. No state set in an effect.
  return useSyncExternalStore(NEVER_CHANGES, VISITOR_ZONE, SERVER_ZONE);
}
const NEVER_CHANGES = () => () => undefined;
const VISITOR_ZONE = (): string | undefined => undefined;
const SERVER_ZONE = (): string | undefined => "UTC";
