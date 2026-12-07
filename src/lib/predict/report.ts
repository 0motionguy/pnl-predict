import "server-only";

import { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";

/**
 * THE OPERATOR'S PREDICT REPORT: a daily report of wallets, accounts, trades, fees and what is owed, labelled as test
 * activity. Postgres only, never a
 * chain read, never a write. Every amount is in micro test dollars (6 decimals) as text, except the rent, in lamports.
 *
 * The words it counts by:
 * - a wallet: any wallet with a booked trade, whether it came through PNL's routes or straight through the engine;
 * - an account: a wallet that traded while signed in to PNL as that same wallet (`PredictTrade.signedIn`, set at the
 *   build). Everything else is only "a wallet";
 * - a window counts the trades and hand-outs CREATED in it (a trade discovery found is created when it was found).
 * Test money is never volume or revenue: the label says so, and no figure here goes on a public screen.
 */

export const REPORT_LABEL = "Devnet test activity, test funds: not volume, not revenue";
const DAY_MS = 24 * 60 * 60 * 1_000;

export interface ReportWindow {
  since: string | null;
  wallets: number;
  accounts: number;
  demoWallets: number;
  ownWallets: number;
  directWallets: number;
  picks: number;
  directPicks: number;
  claims: number;
  dollarsInMicro: string;
  feesReceivedMicro: string;
  claimsPaidMicro: string;
  /** Sent and not yet booked: pending, or landed and waiting for its finalized read. */
  waiting: number;
  failed: number;
  /** Fee-bearing transactions the sweep found and could not book (more than one trade, a sell, another market). */
  unbooked: number;
  /** Transactions PNL's fund wallet signed as fee payer, and the account rent it paid in them. */
  feePaidSends: number;
  rentPaidLamports: string;
  handOuts: { faucet: number; faucetMicro: string; topUps: number; topUpMicro: string; refused: number };
}

export interface PredictReport {
  label: typeof REPORT_LABEL;
  network: "devnet";
  at: string;
  markets: Record<string, number>;
  allTime: ReportWindow;
  lastDay: ReportWindow;
  /** What the booked fee receipts owe, by kind (`trader`, `referral`, `pnl`) and status (`held`, then paid ones). */
  owed: { kind: string; status: string; count: number; amountMicro: string }[];
}

type TradeRow = {
  wallets: bigint; accounts: bigint; demo: bigint; own: bigint; direct: bigint; picks: bigint; directPicks: bigint;
  claims: bigint; dollarsIn: bigint; fees: bigint; claimsPaid: bigint; waiting: bigint; failed: bigint; unbooked: bigint;
  sends: bigint; rent: bigint;
};
type FundingRow = { faucet: bigint; faucetMicro: bigint; topUps: bigint; topUpMicro: bigint; refused: bigint };

const n = (value: bigint | number | null | undefined) => Number(value ?? 0);
const t = (value: bigint | number | null | undefined) => (value ?? 0).toString();

async function windowOf(since: Date | null): Promise<ReportWindow> {
  const from = since ?? new Date(0);
  const [trades] = await db().$queryRaw<TradeRow[]>(Prisma.sql`
    SELECT
      COUNT(DISTINCT "wallet") FILTER (WHERE "state" = 'booked') AS "wallets",
      COUNT(DISTINCT "wallet") FILTER (WHERE "state" = 'booked' AND "signedIn") AS "accounts",
      COUNT(DISTINCT "wallet") FILTER (WHERE "state" = 'booked' AND "walletKind" = 'demo') AS "demo",
      COUNT(DISTINCT "wallet") FILTER (WHERE "state" = 'booked' AND "walletKind" = 'own') AS "own",
      COUNT(DISTINCT "wallet") FILTER (WHERE "state" = 'booked' AND "walletKind" = 'direct') AS "direct",
      COUNT(*) FILTER (WHERE "state" = 'booked' AND "kind" = 'buy') AS "picks",
      COUNT(*) FILTER (WHERE "state" = 'booked' AND "kind" = 'buy' AND "source" = 'sweep') AS "directPicks",
      COUNT(*) FILTER (WHERE "state" = 'booked' AND "kind" = 'claim') AS "claims",
      COALESCE(SUM("usdcInMicro") FILTER (WHERE "state" = 'booked' AND "kind" = 'buy'), 0) AS "dollarsIn",
      COALESCE(SUM("creatorReceiptMicro") FILTER (WHERE "state" = 'booked'), 0) AS "fees",
      COALESCE(SUM("claimPaidMicro") FILTER (WHERE "state" = 'booked' AND "kind" = 'claim'), 0) AS "claimsPaid",
      COUNT(*) FILTER (WHERE "state" IN ('pending', 'landed')) AS "waiting",
      COUNT(*) FILTER (WHERE "state" IN ('failed', 'expired')) AS "failed",
      COUNT(*) FILTER (WHERE "state" = 'unbooked') AS "unbooked",
      COUNT(*) FILTER (WHERE "source" = 'relay' AND "sentAt" IS NOT NULL) AS "sends",
      COALESCE(SUM("rentLamports") FILTER (WHERE "source" = 'relay' AND "sentAt" IS NOT NULL), 0) AS "rent"
    FROM "PredictTrade" WHERE "createdAt" >= ${from}`);
  const [funding] = await db().$queryRaw<FundingRow[]>(Prisma.sql`
    SELECT
      COUNT(*) FILTER (WHERE "source" = 'faucet' AND "state" = 'sent') AS "faucet",
      COALESCE(SUM("amountMicro") FILTER (WHERE "source" = 'faucet' AND "state" = 'sent'), 0) AS "faucetMicro",
      COUNT(*) FILTER (WHERE "source" = 'pnl' AND "state" = 'sent') AS "topUps",
      COALESCE(SUM("amountMicro") FILTER (WHERE "source" = 'pnl' AND "state" = 'sent'), 0) AS "topUpMicro",
      COUNT(*) FILTER (WHERE "state" = 'refused') AS "refused"
    FROM "PredictFunding" WHERE "createdAt" >= ${from}`);
  return {
    since: since === null ? null : since.toISOString(),
    wallets: n(trades?.wallets),
    accounts: n(trades?.accounts),
    demoWallets: n(trades?.demo),
    ownWallets: n(trades?.own),
    directWallets: n(trades?.direct),
    picks: n(trades?.picks),
    directPicks: n(trades?.directPicks),
    claims: n(trades?.claims),
    dollarsInMicro: t(trades?.dollarsIn),
    feesReceivedMicro: t(trades?.fees),
    claimsPaidMicro: t(trades?.claimsPaid),
    waiting: n(trades?.waiting),
    failed: n(trades?.failed),
    unbooked: n(trades?.unbooked),
    feePaidSends: n(trades?.sends),
    rentPaidLamports: t(trades?.rent),
    handOuts: { faucet: n(funding?.faucet), faucetMicro: t(funding?.faucetMicro), topUps: n(funding?.topUps), topUpMicro: t(funding?.topUpMicro), refused: n(funding?.refused) },
  };
}

/** The report at `now`: every market by status, all time, the last 24 hours, and what the fee receipts owe. */
export async function predictReport(now: Date = new Date()): Promise<PredictReport> {
  const [markets, allTime, lastDay, owed] = await Promise.all([
    db().predictMarket.groupBy({ by: ["status"], _count: { _all: true } }),
    windowOf(null),
    windowOf(new Date(now.getTime() - DAY_MS)),
    db().predictAccrual.groupBy({ by: ["kind", "status"], _count: { _all: true }, _sum: { amountMicro: true }, orderBy: [{ kind: "asc" }, { status: "asc" }] }),
  ]);
  return {
    label: REPORT_LABEL,
    network: "devnet",
    at: now.toISOString(),
    markets: Object.fromEntries(markets.map((row) => [row.status, row._count._all])),
    allTime,
    lastDay,
    owed: owed.map((row) => ({ kind: row.kind, status: row.status, count: row._count._all, amountMicro: t(row._sum.amountMicro) })),
  };
}
