"use client";

import { useEffect, useState, type ReactNode } from "react";

import type { PredictMarketView } from "@/lib/predict/contract";

import { openOrder } from "./predict-format";
import { MarketCard, useMyPositions } from "./predict-hub";
import { usePredictNow } from "./predict-now";

/** How many open markets Home's row carries at most; the hub holds them all. */
export const HOME_PREDICT_MAX = 6;

type Read = { readAt: string; markets: readonly PredictMarketView[] };

/** PURE: the markets Home shows: those taking picks at `now`, in the hub's order (a trader against a coin first, his main
 *  format; then the soonest to close, the one to pick now; `openOrder`), at most `HOME_PREDICT_MAX`. */
export function homeMarkets(markets: readonly PredictMarketView[], now: number): PredictMarketView[] {
  return markets
    .filter((one) => (one.status === "open" || one.status === "draft") && Date.parse(one.opensAt) <= now && Date.parse(one.closesAt) > now)
    .sort(openOrder)
    .slice(0, HOME_PREDICT_MAX);
}

/**
 * PREDICT ON HOME. The markets taking picks now, as the hub's own cards (`MarketCard`: the same faces, chances and
 * keys, the same trade window) in one row that scrolls sideways, as Watch live's does. A card's keys trade on Home
 * itself; its title opens the market. Nothing at all, not even the head, while Predict is dark (the read answers 404)
 * or no market takes picks.
 *
 * The public list's own read (`GET /api/v2/predict/markets?filter=active`, held ten seconds for everybody), asked once
 * after Home has drawn: Home's own reads and first paint carry nothing of Predict.
 */
export function HomePredict({ head }: { head: ReactNode }) {
  const [read, setRead] = useState<Read | null>(null);
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        const response = await fetch("/api/v2/predict/markets?filter=active", { headers: { accept: "application/json" }, credentials: "same-origin", signal: AbortSignal.timeout(10_000) });
        if (!response.ok) return;
        const body = (await response.json()) as Partial<Read> | null;
        if (live && body !== null && typeof body.readAt === "string" && Array.isArray(body.markets)) setRead({ readAt: body.readAt, markets: body.markets });
      } catch {
        // No row is the honest answer when the read fails.
      }
    })();
    return () => {
      live = false;
    };
  }, []);
  if (read === null) return null;
  return <Row read={read} head={head} />;
}

function Row({ read, head }: { read: Read; head: ReactNode }) {
  const now = usePredictNow(read.readAt);
  const mine = useMyPositions();
  const shown = homeMarkets(read.markets, now);
  if (shown.length === 0) return null;
  return (
    <>
      {head}
      <p className="pd-sub pd-home-sub">Pick who wins. Test dollars on Solana Devnet</p>
      <ul className="pd-home" aria-label="Predict" tabIndex={0}>
        {shown.map((market) => (
          <li key={market.id}>
            <MarketCard market={market} now={now} mine={mine.get(market.id)?.side ?? null} />
          </li>
        ))}
      </ul>
    </>
  );
}
