import "server-only";

import type { db } from "@/lib/db";

/**
 * THE LASTING RATIONS ON THE FUND WALLET'S SOL, counted from PredictTrade rows so they survive a restart. trade.ts counts a caller's and a network's own picks at
 * build time; send.ts counts everybody's at send time, under one lock, from picks actually sent, so builds nobody
 * sends cannot use up everybody's allowance.
 */

/** Picks whose account rent PNL pays. */
export const RENT_RATIONS = { perCallerDay: 10, perNetworkDay: 30, perHour: 30, perDay: 120 } as const;
/**
 * Picks and sells whose network fee PNL pays: a backstop once a wallet's accounts exist and no rent is due (10,000 a
 * day is 0.1 SOL). Claims are never counted: a winner can always collect.
 */
export const SEND_RATIONS = { perNetworkHour: 120, perHour: 1_500, perDay: 10_000 } as const;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

type Counter = Pick<ReturnType<typeof db>, "predictTrade">;

/** Rent-paid picks SENT over everybody (pending, landed or booked), by their send time. */
export async function rentSentCounts(client: Counter, now: Date): Promise<{ lastHour: number; lastDay: number }> {
  const sent = { kind: "buy", rentLamports: { gt: 0n }, state: { in: ["pending", "landed", "booked"] } };
  const [lastHour, lastDay] = await Promise.all([
    client.predictTrade.count({ where: { ...sent, sentAt: { gt: new Date(now.getTime() - HOUR_MS) } } }),
    client.predictTrade.count({ where: { ...sent, sentAt: { gt: new Date(now.getTime() - DAY_MS) } } }),
  ]);
  return { lastHour, lastDay };
}

/**
 * Picks and sells PNL SENT (any state past built: one that failed on chain still cost its fee), by their send time.
 * Only the relay's own: a trade discovery found on chain cost PNL nothing, and counting it would let direct engine
 * volume pause every PNL pick.
 */
export async function picksSentCounts(client: Counter, networkHash: string | null, now: Date): Promise<{ network: number; lastHour: number; lastDay: number }> {
  const sent = { kind: { in: ["buy", "sell"] }, source: "relay", sentAt: { not: null } };
  const hour = new Date(now.getTime() - HOUR_MS);
  const [network, lastHour, lastDay] = await Promise.all([
    networkHash === null ? Promise.resolve(0) : client.predictTrade.count({ where: { ...sent, networkHash, sentAt: { gt: hour } } }),
    client.predictTrade.count({ where: { ...sent, sentAt: { gt: hour } } }),
    client.predictTrade.count({ where: { ...sent, sentAt: { gt: new Date(now.getTime() - DAY_MS) } } }),
  ]);
  return { network, lastHour, lastDay };
}
