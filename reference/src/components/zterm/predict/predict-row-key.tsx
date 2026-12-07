"use client";

import NextLink from "next/link";
import { useSyncExternalStore } from "react";

import { isSubjectKey, subjectKeyOf, type PredictIndex, type PredictIndexEntry } from "@/lib/predict/contract";
import { zPath } from "@/lib/v2/z-path";

import "@/styles/zterm-ui-predict-key.css";

/**
 * THE PREDICT KEY ON A BOARD ROW: only for an open market, nothing otherwise, and pressing it never opens the profile.
 * A perps row whose Hyperliquid account has a market taking picks carries one key,
 * "Predict", to that market's page, which opens on its card and its two keys; the soonest to close when there are more.
 * A row with no open market shows nothing.
 *
 * One read for the whole screen (`GET /api/v2/predict/index`, held ten seconds for everybody), asked by the first key
 * that mounts and kept for a minute; a 404 (Predict dark) or a failed read draws no key anywhere.
 */
const KEEP_MS = 60_000;

type Store = { index: PredictIndex | null; at: number; asking: boolean };
let store: Store = { index: null, at: 0, asking: false };
const listeners = new Set<() => void>();
const emit = () => {
  for (const one of listeners) one();
};

async function ask(): Promise<void> {
  store = { ...store, asking: true };
  let index: PredictIndex | null = null;
  try {
    // A read that hangs would hold `asking` for good and no key would ever show: ten seconds, then no key until the next beat.
    const response = await fetch("/api/v2/predict/index", { headers: { accept: "application/json" }, credentials: "same-origin", signal: AbortSignal.timeout(10_000) });
    if (response.ok) {
      const body = (await response.json()) as Partial<PredictIndex> | null;
      if (body !== null && typeof body.readAt === "string" && body.byTrader !== null && typeof body.byTrader === "object") index = body as PredictIndex;
    }
  } catch {
    // No key is the honest answer when the read fails.
  }
  store = { index, at: Date.now(), asking: false };
  emit();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!store.asking && Date.now() - store.at > KEEP_MS) void ask();
  return () => {
    listeners.delete(listener);
  };
}
const snapshot = () => store.index;
const serverSnapshot = () => null;

/** Test seam: forget the read. */
export function forgetPredictIndex(): void {
  store = { index: null, at: 0, asking: false };
}

/** PURE: the market a row's key opens: its trader's markets taking picks at `now`, the soonest to close. */
export function rowMarketOf(index: PredictIndex | null, address: string, now: number): PredictIndexEntry | null {
  if (index === null) return null;
  const key = subjectKeyOf(address);
  if (!isSubjectKey(key)) return null;
  const open = (index.byTrader[key] ?? []).filter((one) => one.status === "open" && Date.parse(one.closesAt) > now);
  open.sort((a, b) => Date.parse(a.closesAt) - Date.parse(b.closesAt));
  return open[0] ?? null;
}

const askNothing = () => () => {};

/* ONE CLOCK FOR EVERY KEY. A market stops taking picks at its close, so the keys look at the time: one shared beat every
   30 s (never a timer per row), which also asks the index again once it is a minute old, so a board left open drops a key
   whose picks closed and gains one that opened. A hidden tab's beat asks nothing. */
const BEAT_MS = 30_000;
let clock = 0;
let beat: ReturnType<typeof setInterval> | null = null;
const clockListeners = new Set<() => void>();
function subscribeClock(listener: () => void): () => void {
  clockListeners.add(listener);
  if (beat === null) {
    clock = Date.now();
    beat = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      clock = Date.now();
      if (!store.asking && clock - store.at > KEEP_MS && listeners.size > 0) void ask();
      for (const one of clockListeners) one();
    }, BEAT_MS);
  }
  return () => {
    clockListeners.delete(listener);
    if (clockListeners.size === 0 && beat !== null) {
      clearInterval(beat);
      beat = null;
    }
  };
}
const clockSnapshot = () => clock;
const clockOnServer = () => 0;

/** The keys' shared clock in ms: 0 until a key mounts (every open market counts until then), then a beat every 30 s. */
export function usePredictClock(on = true): number {
  return useSyncExternalStore(on ? subscribeClock : askNothing, on ? clockSnapshot : clockOnServer, clockOnServer);
}

/** The board's own look at the same read: null until it answers, on a 404 or a failed read; `on` false asks nothing. */
export function usePredictIndex(on: boolean): PredictIndex | null {
  return useSyncExternalStore(on ? subscribe : askNothing, on ? snapshot : serverSnapshot, serverSnapshot);
}

/** PURE: whether any of these Hyperliquid accounts has a market taking picks at `now`: the board keeps the key's slot on
 *  every row while one does (zterm-ui-predict-key.css), so the columns never jump. */
export function anyRowMarket(index: PredictIndex | null, addresses: readonly string[], now: number): boolean {
  return index !== null && addresses.some((address) => rowMarketOf(index, address, now) !== null);
}

export function PredictRowKey({ address, name }: { address: string; name: string }) {
  const index = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  const market = rowMarketOf(index, address, usePredictClock());
  if (market === null) return null;
  return (
    <NextLink prefetch={false} className="pk-bt pk-sm pd-rowkey" href={zPath(`/v2/predict/${encodeURIComponent(market.slug)}`)} aria-label={`Predict on ${name}: ${market.question}`} onClick={(e) => e.stopPropagation()}>
      Predict
    </NextLink>
  );
}
