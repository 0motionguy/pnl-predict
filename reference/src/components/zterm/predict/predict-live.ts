"use client";

import { useSyncExternalStore } from "react";

import type { PredictMarketView } from "@/lib/predict/contract";

/**
 * THE NEWEST PRICE THIS BROWSER HAS SEEN FOR A MARKET (a card's key must not say "Buy 50¢" when the window it opens
 * says 52¢). A card shows the market's stored price, read from the chain once a minute; the trade window's quote
 * reads the chain live, every 15 s and again right after a booked trade. Every quote the window reads is kept here with
 * its time, and a card's keys and odds show whichever is newer: the stored reading or the live one. So the card behind
 * the window, and every card of that market on the page, agrees with the window the moment it has a quote.
 *
 * Kept for SEEN_FOR_MS in this browser's storage, so a page opened again within a few minutes does not step back to a
 * reading older than the trade it just made; by then the stored reading has caught up and wins on its own time.
 */
const KEY = "pnl.predict.seen";
const SEEN_FOR_MS = 5 * 60_000;

type Seen = { yes: number; at: number };
let seen: Map<string, Seen> | null = null;
const listeners = new Set<() => void>();

function table(): Map<string, Seen> {
  if (seen !== null) return seen;
  seen = new Map();
  try {
    const kept = JSON.parse(window.localStorage.getItem(KEY) ?? "{}") as Record<string, unknown>;
    const fresh = Date.now() - SEEN_FOR_MS;
    for (const [market, value] of Object.entries(kept)) {
      const one = value as Partial<Seen> | null;
      if (typeof one?.yes === "number" && typeof one.at === "number" && one.at > fresh && one.yes >= 0 && one.yes <= 1) seen.set(market, { yes: one.yes, at: one.at });
    }
  } catch {
    // No storage, or a value this code did not write: start empty.
  }
  return seen;
}

/** A live YES price read for `market` at `at` (a quote's own read). An older one than kept is ignored. */
export function sawPrice(market: string, yes: number, at: number = Date.now()): void {
  if (!Number.isFinite(yes) || yes < 0 || yes > 1) return;
  const all = table();
  const was = all.get(market);
  if (was !== undefined && was.at >= at) return;
  all.set(market, { yes, at });
  try {
    const fresh = Date.now() - SEEN_FOR_MS;
    window.localStorage.setItem(KEY, JSON.stringify(Object.fromEntries([...all].filter(([, one]) => one.at > fresh))));
  } catch {
    // Storage full or off: the page still agrees with itself.
  }
  for (const one of listeners) one();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** The YES price to show for a market: the newer of its stored reading and the live one this browser saw; null if neither. */
export function useYesPrice(market: PredictMarketView): number | null {
  const live = useSyncExternalStore(
    subscribe,
    () => table().get(market.id),
    () => undefined,
  );
  const stored = market.price;
  if (live === undefined) return stored?.yes ?? null;
  if (stored !== null && Date.parse(stored.readAt) >= live.at) return stored.yes;
  return live.yes;
}
