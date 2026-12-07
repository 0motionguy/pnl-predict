import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "@/generated/prisma/client";

/**
 * THE OPERATOR'S PREDICT REPORT on a real Postgres engine (PGlite, in memory, both reviewed Predict SQL files): who
 * counts as a wallet and who as an account, what each window counts, and what the fee receipts owe.
 */

vi.mock("server-only", () => ({}));
const fake = { client: null as unknown as PrismaClient };
vi.mock("@/lib/db", () => ({ db: () => fake.client }));

const { predictReport, REPORT_LABEL } = await import("./report");

const DOLLAR = 1_000_000n;
const NOW = new Date("2026-12-06T12:00:00Z");
const HOURS_AGO = (hours: number) => new Date(NOW.getTime() - hours * 3_600_000);
let pg: PGlite;
let server: PGLiteSocketServer;
let serial = 0;

beforeAll(async () => {
  pg = new PGlite();
  server = new PGLiteSocketServer({ db: pg, host: "127.0.0.1", port: 0, maxConnections: 4 });
  await server.start();
  const { PrismaPg } = await import("@prisma/adapter-pg");
  const { PrismaClient } = await import("@/generated/prisma/client");
  fake.client = new PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:postgres@${server.getServerConn()}/postgres`, max: 2 }) });
  await pg.exec(readFileSync("prisma/sql/2026-12-05-zz-predict.sql", "utf8"));
  await pg.exec(readFileSync("prisma/sql/2026-12-05-zzz-predict-operator-and-rations.sql", "utf8"));
});

afterAll(async () => {
  await fake.client.$disconnect();
  await server.stop();
  await pg.close();
});

beforeEach(async () => {
  await pg.exec(`DELETE FROM "PredictTrade"; DELETE FROM "PredictFunding"; DELETE FROM "PredictAccrual";`);
});

type Trade = Parameters<PrismaClient["predictTrade"]["create"]>[0]["data"];
const trade = (over: Partial<Trade>) => {
  serial += 1;
  return fake.client.predictTrade.create({
    data: { marketId: "m1", kind: "buy", wallet: "w-demo", walletKind: "demo", state: "booked", source: "relay", signature: `sig-${serial}`, sentAt: HOURS_AGO(1), createdAt: HOURS_AGO(1), ...over },
  });
};

describe("the Predict report", () => {
  it("counts every booked wallet, and as an account only one that traded signed in as itself", async () => {
    await trade({ wallet: "w-demo", usdcInMicro: 10n * DOLLAR, creatorReceiptMicro: 100_000n, rentLamports: 4_078_560n });
    await trade({ wallet: "w-demo", kind: "claim", usdcInMicro: null, claimPaidMicro: 18n * DOLLAR, createdAt: HOURS_AGO(0.5) });
    await trade({ wallet: "w-own", walletKind: "own", signedIn: true, usdcInMicro: 20n * DOLLAR, creatorReceiptMicro: 200_000n, createdAt: HOURS_AGO(30) });
    // A direct buy, even one carrying a send time and rent, was paid by its own wallet: never PNL's fee or rent.
    await trade({ wallet: "w-direct", walletKind: "direct", source: "sweep", rentLamports: 999n, usdcInMicro: 5n * DOLLAR, creatorReceiptMicro: 50_000n });
    // Not booked: never a wallet, an account or a pick, each counted under its own state instead.
    await trade({ wallet: "w-pending", state: "pending", signedIn: true });
    await trade({ wallet: "w-landed", state: "landed" });
    await trade({ wallet: "w-failed", state: "failed" });
    await trade({ wallet: "w-gone", state: "expired", signature: null, sentAt: null });
    await trade({ wallet: "w-many", kind: "unbooked", state: "unbooked", walletKind: "direct", source: "sweep", sentAt: null });
    await trade({ wallet: "w-built", state: "built", signature: null, sentAt: null });

    const report = await predictReport(NOW);
    expect(report.label).toBe(REPORT_LABEL);
    expect(report.network).toBe("devnet");
    expect(report.allTime).toMatchObject({
      since: null, wallets: 3, accounts: 1, demoWallets: 1, ownWallets: 1, directWallets: 1, picks: 3, directPicks: 1, claims: 1,
      dollarsInMicro: (35n * DOLLAR).toString(), feesReceivedMicro: "350000", claimsPaidMicro: (18n * DOLLAR).toString(),
      waiting: 2, failed: 2, unbooked: 1,
      // PNL's fund wallet signed as fee payer for every relayed send (the direct one paid its own way in).
      feePaidSends: 6, rentPaidLamports: "4078560",
    });
    // The last 24 hours leave out the signed-in wallet's pick of 30 hours ago, so no account traded in them.
    expect(report.lastDay).toMatchObject({ since: HOURS_AGO(24).toISOString(), wallets: 2, accounts: 0, ownWallets: 0, picks: 2, dollarsInMicro: (15n * DOLLAR).toString() });
  });

  it("adds up the hand-outs by source and what the fee receipts owe by kind and status", async () => {
    await fake.client.predictFunding.createMany({
      data: [
        { wallet: "a", walletKind: "demo", callerHash: "c1", source: "faucet", amountMicro: 1_000n * DOLLAR, state: "sent", createdAt: HOURS_AGO(2) },
        { wallet: "b", walletKind: "demo", callerHash: "c2", source: "pnl", amountMicro: 100n * DOLLAR, state: "sent", createdAt: HOURS_AGO(2) },
        { wallet: "c", walletKind: "own", callerHash: "c3", source: "pnl", amountMicro: 100n * DOLLAR, state: "sending", createdAt: HOURS_AGO(2) },
        { wallet: "d", walletKind: "demo", callerHash: "c4", source: "none", amountMicro: 0n, state: "refused", createdAt: HOURS_AGO(48) },
      ],
    });
    await fake.client.predictAccrual.createMany({
      data: [
        { tradeId: "t1", marketId: "m1", kind: "trader", beneficiary: "hl:0xa", amountMicro: 25_000n },
        { tradeId: "t1", marketId: "m1", kind: "trader", beneficiary: "hl:0xb", amountMicro: 25_000n },
        { tradeId: "t1", marketId: "m1", kind: "referral", beneficiary: "ref:sharer01", amountMicro: 20_000n },
        { tradeId: "t1", marketId: "m1", kind: "pnl", beneficiary: "pnl", amountMicro: 30_000n },
      ],
    });
    const report = await predictReport(NOW);
    expect(report.allTime.handOuts).toEqual({ faucet: 1, faucetMicro: (1_000n * DOLLAR).toString(), topUps: 1, topUpMicro: (100n * DOLLAR).toString(), refused: 1 });
    expect(report.lastDay.handOuts.refused).toBe(0);
    expect(report.owed).toEqual([
      { kind: "pnl", status: "held", count: 1, amountMicro: "30000" },
      { kind: "referral", status: "held", count: 1, amountMicro: "20000" },
      { kind: "trader", status: "held", count: 2, amountMicro: "50000" },
    ]);
  });

  it("answers zeros, never a gap, on an empty database", async () => {
    const report = await predictReport(NOW);
    expect(report.markets).toEqual({});
    expect(report.owed).toEqual([]);
    expect(report.allTime).toMatchObject({ wallets: 0, accounts: 0, picks: 0, dollarsInMicro: "0", feesReceivedMicro: "0", rentPaidLamports: "0" });
  });
});
