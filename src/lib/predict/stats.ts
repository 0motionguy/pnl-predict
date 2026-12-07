import "server-only";

import { Prisma } from "@/generated/prisma/client";

import { db } from "@/lib/db";

/**
 * THE PICKS EACH MARKET HAS TAKEN, for the hub's figures bar and each card. Booked trades only (`PredictTrade`, a
 * finalized read of the transaction's own balances), in Devnet TEST dollars: every screen that shows these says so, and no
 * figure here is volume or revenue in money. One grouped statement.
 */
export type MarketPicks = { picks: number; wallets: number; dollars: number; claims: number; paid: number };
export type PredictStats = { byMarket: Record<string, MarketPicks>; total: MarketPicks };

type Row = { marketId: string; picks: bigint; wallets: bigint; dollarsIn: bigint; claims: bigint; paid: bigint };

const micro = (value: bigint | number) => Number(value) / 1_000_000;

export async function readPredictStats(): Promise<PredictStats> {
  const rows = await db().$queryRaw<Row[]>(Prisma.sql`
    SELECT "marketId",
      COUNT(*) FILTER (WHERE "kind" = 'buy') AS "picks",
      COUNT(DISTINCT "wallet") FILTER (WHERE "kind" = 'buy') AS "wallets",
      COALESCE(SUM("usdcInMicro") FILTER (WHERE "kind" = 'buy'), 0) AS "dollarsIn",
      COUNT(*) FILTER (WHERE "kind" = 'claim') AS "claims",
      COALESCE(SUM("claimPaidMicro") FILTER (WHERE "kind" = 'claim'), 0) AS "paid"
    FROM "PredictTrade" WHERE "state" = 'booked'
    GROUP BY "marketId"`);
  const [all] = await db().$queryRaw<{ wallets: bigint }[]>(Prisma.sql`
    SELECT COUNT(DISTINCT "wallet") AS "wallets" FROM "PredictTrade" WHERE "state" = 'booked' AND "kind" = 'buy'`);
  const byMarket: Record<string, MarketPicks> = {};
  const total: MarketPicks = { picks: 0, wallets: Number(all?.wallets ?? 0), dollars: 0, claims: 0, paid: 0 };
  for (const row of rows) {
    const one = { picks: Number(row.picks), wallets: Number(row.wallets), dollars: micro(row.dollarsIn), claims: Number(row.claims), paid: micro(row.paid) };
    byMarket[row.marketId] = one;
    total.picks += one.picks;
    total.dollars += one.dollars;
    total.claims += one.claims;
    total.paid += one.paid;
  }
  return { byMarket, total };
}
