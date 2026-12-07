import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, PublicKey } from "@solana/web3.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "@/generated/prisma/client";
import { TEST_USDC_MINT } from "@/lib/predict/contract";

/**
 * BOOKING ON A REAL POSTGRES (PGlite) FROM A SCRIPTED FINALIZED TRANSACTION. What a trade books comes from the
 * transaction's own token balances, once; the fee parts always add up to the creator account's receipt (1,000 test
 * dollars in gives 10 protocol, 2.5 + 2.5 traders, 2 referrer, 3 PNL); and an answer that does not prove an amount
 * books nothing (never 0.02 booked as 100.02, never a trade booked with no balances at all).
 */

vi.mock("server-only", () => ({}));

/** One token account in the scripted transaction: its fixed position, owner, mint, and its amounts before and after
 *  (null = no entry). `preOwnerHidden` drops the owner field from its "before" entry, as an RPC may. */
interface Account { index: number; owner: string; mint: string; before: bigint | null; after: bigint | null; preOwnerHidden?: boolean; newHere?: boolean; entryMint?: string }
const fake = vi.hoisted(() => ({
  client: null as unknown as PrismaClient,
  tx: null as null | { slot: number; blockTime: number; err: unknown; accounts: Account[]; withKeys: boolean; dropArrays?: boolean },
  reads: 0,
  /** Nodes that do not have the transaction yet (they answer null). */
  lagging: new Set<string>(),
  /** Nodes that return the transaction without its token balances (a node that keeps no such history). */
  bare: new Set<string>(),
  referrer: { ok: true, referrerWallet: "R" } as { ok: true; referrerWallet: string } | { ok: false; reason: "unknown" | "self" | "same_x" },
  referrerAsked: [] as string[],
}));

vi.mock("@/lib/db", () => ({ db: () => fake.client }));
vi.mock("@/lib/observability/log", () => ({ log: () => undefined }));
vi.mock("./port/referral", () => ({
  predictReferrerOf: async (code: string) => {
    fake.referrerAsked.push(code);
    return fake.referrer;
  },
}));
vi.mock("./wall", async (original) => {
  const actual = await original<typeof import("./wall")>();
  const entry = (account: Account, amount: bigint, side: "pre" | "post") => ({
    accountIndex: account.index,
    mint: account.entryMint ?? account.mint,
    ...(side === "pre" && account.preOwnerHidden ? {} : { owner: account.owner }),
    uiTokenAmount: { amount: amount.toString(), decimals: 6, uiAmount: null, uiAmountString: "" },
  });
  const node = (name: string) => ({
    getTransaction: async () => {
      fake.reads += 1;
      const tx = fake.tx;
      if (tx === null || fake.lagging.has(name)) return null;
      const size = Math.max(...tx.accounts.map((account) => account.index)) + 1;
      const preBalances = Array.from({ length: size }, (_, index) => (tx.accounts.find((account) => account.index === index)?.newHere ? 0 : 2_039_280));
      const keys = Array.from({ length: size }, (_, index) => {
        const account = tx.accounts.find((one) => one.index === index);
        return account === undefined ? Keypair.generate().publicKey : getAssociatedTokenAddressSync(new PublicKey(account.mint), new PublicKey(account.owner), true);
      });
      return {
        slot: tx.slot,
        blockTime: tx.blockTime,
        meta: {
          err: tx.err,
          preBalances,
          postBalances: preBalances,
          ...(tx.dropArrays || fake.bare.has(name)
            ? {}
            : {
                preTokenBalances: tx.accounts.filter((account) => account.before !== null).map((account) => entry(account, account.before!, "pre")),
                postTokenBalances: tx.accounts.filter((account) => account.after !== null).map((account) => entry(account, account.after!, "post")),
              }),
        },
        transaction: tx.withKeys ? { message: { getAccountKeys: () => ({ length: keys.length, get: (index: number) => keys[index] }) } } : {},
      };
    },
  });
  // The real wall's walk (wall.ts withDevnet): a node that throws hands the call to the next; none left = unanswered.
  const nodes = [node("primary"), node("backup")];
  return {
    ...actual,
    withDevnet: async (_purpose: string, call: (c: unknown) => Promise<unknown>) => {
      let error: unknown;
      for (const connection of nodes) {
        try {
          return { ok: true, value: await call(connection) };
        } catch (caught) {
          error = caught;
        }
      }
      return { ok: false, reason: "node_unanswered", error };
    },
  };
});

const { bookLanded, evidenceOf } = await import("./book");

const TRADER_A = `hl:0x${"a".repeat(40)}`;
const TRADER_B = `hl:0x${"b".repeat(40)}`;
const DOLLAR = 1_000_000n;
let pg: PGlite;
let server: PGLiteSocketServer;
let authority: PublicKey;
let wallet: PublicKey;
let yesMint: PublicKey;
let noMint: PublicKey;
let nextSignature = 1;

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
  await pg.exec(`DELETE FROM "PredictTrade"; DELETE FROM "PredictAccrual"; DELETE FROM "PredictReferral"; DELETE FROM "PredictMarket"`);
  authority = Keypair.generate().publicKey;
  wallet = Keypair.generate().publicKey;
  yesMint = Keypair.generate().publicKey;
  noMint = Keypair.generate().publicKey;
  fake.tx = null;
  fake.reads = 0;
  fake.lagging = new Set();
  fake.bare = new Set();
  fake.referrer = { ok: true, referrerWallet: Keypair.generate().publicKey.toBase58() };
  fake.referrerAsked = [];
  await fake.client.predictMarket.create({
    data: {
      id: "m1", slug: "m1", category: "trader_vs", template: "head_to_head", question: "q", yesLabel: "Yes", noLabel: "No",
      subjects: [], rules: {}, beneficiaries: [TRADER_A, TRADER_B],
      opensAt: new Date(), closesAt: new Date(), measureFrom: new Date(), observesAt: new Date(), resolvesAfter: new Date(),
      engineMarketId: 7n, marketAddress: Keypair.generate().publicKey.toBase58(), yesMint: yesMint.toBase58(), noMint: noMint.toBase58(),
      authority: authority.toBase58(), seedMicro: 200n * DOLLAR, initialPriceBps: 5_000, createdBy: "test",
    },
  });
});

async function landed(input: { kind?: "buy" | "sell" | "claim"; side?: "yes" | "no"; refCode?: string; by?: PublicKey } = {}): Promise<string> {
  const signature = `${"5".repeat(80)}${String(nextSignature++).padStart(8, "0")}`;
  await fake.client.predictTrade.create({
    data: {
      marketId: "m1", kind: input.kind ?? "buy", wallet: (input.by ?? wallet).toBase58(), walletKind: "demo", side: input.kind === "claim" ? null : (input.side ?? "no"),
      amountInMicro: 1_000n * DOLLAR, minOutMicro: 1n, messageHash: signature, signature, state: "landed", refCode: input.refCode ?? null, lastValidBlockHeight: 150n,
    },
  });
  return signature;
}

/**
 * A finalized first buy: the buyer's test dollars (position 3) fall by `dollarsIn`; the picked side's account
 * (position 4) is created here and receives `tokensOut`; the creator's fee account (position 5) holds 100 test dollars
 * of seed and fees already and receives `receipt`.
 */
function buyTx(input: { who?: PublicKey; sideMint: PublicKey; dollarsIn: bigint; tokensOut: bigint; receipt: bigint; withKeys?: boolean }): Account[] {
  const who = (input.who ?? wallet).toBase58();
  const accounts: Account[] = [
    { index: 3, owner: who, mint: TEST_USDC_MINT, before: 5_000n * DOLLAR, after: 5_000n * DOLLAR - input.dollarsIn },
    { index: 4, owner: who, mint: input.sideMint.toBase58(), before: null, after: input.tokensOut, newHere: true },
  ];
  if (!(input.who ?? wallet).equals(authority)) accounts.push({ index: 5, owner: authority.toBase58(), mint: TEST_USDC_MINT, before: 100n * DOLLAR, after: 100n * DOLLAR + input.receipt });
  fake.tx = { slot: 321, blockTime: 1_765_000_000, err: null, accounts, withKeys: input.withKeys ?? true };
  return accounts;
}

/**
 * A finalized sell: the sold side's account (position 4) held 40 shares and gives `sharesIn`; the seller's test dollars
 * (position 3, or new here with `dollarsNew`) receive `dollarsOut`; the creator's fee account (position 5) `receipt`.
 */
function sellTx(input: { sideMint: PublicKey; sharesIn: bigint; dollarsOut: bigint; receipt: bigint; dollarsNew?: boolean }): Account[] {
  const who = wallet.toBase58();
  const accounts: Account[] = [
    input.dollarsNew
      ? { index: 3, owner: who, mint: TEST_USDC_MINT, before: null, after: input.dollarsOut, newHere: true }
      : { index: 3, owner: who, mint: TEST_USDC_MINT, before: 5n * DOLLAR, after: 5n * DOLLAR + input.dollarsOut },
    { index: 4, owner: who, mint: input.sideMint.toBase58(), before: 40n * DOLLAR, after: 40n * DOLLAR - input.sharesIn },
    { index: 5, owner: authority.toBase58(), mint: TEST_USDC_MINT, before: 100n * DOLLAR, after: 100n * DOLLAR + input.receipt },
  ];
  fake.tx = { slot: 333, blockTime: 1_765_000_100, err: null, accounts, withKeys: true };
  return accounts;
}

const accruals = () => fake.client.predictAccrual.findMany({ orderBy: [{ kind: "asc" }, { beneficiary: "asc" }], select: { kind: true, beneficiary: true, amountMicro: true } });
const tradeOf = (signature: string) => fake.client.predictTrade.findUniqueOrThrow({ where: { signature } });

describe("a buy is booked once, from the finalized transaction's own balances", () => {
  it.each([true, false])("books what the chain shows and splits the creator's real receipt (account list in the answer: %s)", async (withKeys) => {
    const signature = await landed();
    buyTx({ sideMint: noMint, dollarsIn: 1_000n * DOLLAR, tokensOut: 3_100n * DOLLAR, receipt: 10n * DOLLAR, withKeys });
    expect(await bookLanded(signature)).toEqual({ state: "booked", kind: "buy" });
    expect(await tradeOf(signature)).toMatchObject({ state: "booked", usdcInMicro: 1_000n * DOLLAR, tokensOutMicro: 3_100n * DOLLAR, creatorReceiptMicro: 10n * DOLLAR, slot: 321n });
    // No referrer: traders 2.5 + 2.5, PNL keeps 5.
    expect(await accruals()).toEqual([
      { kind: "pnl", beneficiary: "pnl", amountMicro: 5_000_000n },
      { kind: "trader", beneficiary: TRADER_A, amountMicro: 2_500_000n },
      { kind: "trader", beneficiary: TRADER_B, amountMicro: 2_500_000n },
    ]);
    expect(await bookLanded(signature)).toEqual({ state: "booked", kind: "buy" });
    expect(await accruals()).toHaveLength(3);
    expect(fake.reads).toBe(1);
  });

  it("the fee example with a referrer: 2.5 + 2.5 traders, 2 referrer, 3 PNL, adding up to the 10 received", async () => {
    const signature = await landed({ refCode: "sharer01" });
    buyTx({ sideMint: noMint, dollarsIn: 1_000n * DOLLAR, tokensOut: 3_100n * DOLLAR, receipt: 10n * DOLLAR });
    await bookLanded(signature);
    const rows = await accruals();
    expect(rows).toEqual([
      { kind: "pnl", beneficiary: "pnl", amountMicro: 3_000_000n },
      { kind: "referral", beneficiary: "ref:sharer01", amountMicro: 2_000_000n },
      { kind: "trader", beneficiary: TRADER_A, amountMicro: 2_500_000n },
      { kind: "trader", beneficiary: TRADER_B, amountMicro: 2_500_000n },
    ]);
    expect(rows.reduce((sum, row) => sum + row.amountMicro, 0n)).toBe(10n * DOLLAR);
  });

  it("a buy by the market's own authority books its fill but no fee: its seed money moves through that account", async () => {
    const signature = await landed({ by: authority, side: "yes" });
    buyTx({ who: authority, sideMint: yesMint, dollarsIn: 10n * DOLLAR, tokensOut: 15n * DOLLAR, receipt: 0n });
    expect(await bookLanded(signature)).toEqual({ state: "booked", kind: "buy" });
    expect(await tradeOf(signature)).toMatchObject({ creatorReceiptMicro: 0n });
    expect(await accruals()).toEqual([]);
  });
});

describe("evidence or nothing", () => {
  it("the creator's 'before' entry without its owner books the real 0.02 fee, never 100.02", async () => {
    const signature = await landed();
    const accounts = buyTx({ sideMint: noMint, dollarsIn: 2n * DOLLAR, tokensOut: 3n * DOLLAR, receipt: 20_000n, withKeys: false });
    accounts.find((account) => account.index === 5)!.preOwnerHidden = true;
    // The position decides: the "after" entry names the creator, so position 5 is theirs, and its "before" entry
    // (owner missing) is paired by position. Summing by owner would have read 0 -> 100.02.
    expect(await bookLanded(signature)).toEqual({ state: "booked", kind: "buy" });
    expect(await tradeOf(signature)).toMatchObject({ creatorReceiptMicro: 20_000n, usdcInMicro: 2n * DOLLAR });
    expect((await accruals()).reduce((sum, row) => sum + row.amountMicro, 0n)).toBe(20_000n);
  });

  it("no account list and no entry naming the creator: nothing says which position is theirs, so the trade holds", async () => {
    const signature = await landed();
    const accounts = buyTx({ sideMint: noMint, dollarsIn: 2n * DOLLAR, tokensOut: 3n * DOLLAR, receipt: 20_000n, withKeys: false });
    accounts.find((account) => account.index === 5)!.owner = Keypair.generate().publicKey.toBase58();
    expect(await bookLanded(signature)).toEqual({ state: "landed", kind: "buy" });
    expect(await accruals()).toEqual([]);
  });

  it("the creator's 'before' entry missing altogether holds the trade (an existing account needs both entries)", async () => {
    const signature = await landed();
    const accounts = buyTx({ sideMint: noMint, dollarsIn: 2n * DOLLAR, tokensOut: 3n * DOLLAR, receipt: 20_000n });
    accounts.find((account) => account.index === 5)!.before = null;
    expect(await bookLanded(signature)).toEqual({ state: "landed", kind: "buy" });
    expect(await tradeOf(signature)).toMatchObject({ state: "landed", creatorReceiptMicro: null });
    expect(await accruals()).toEqual([]);
  });

  it.each(["buy", "claim"] as const)("an answer without balance arrays holds a %s", async (kind) => {
    const signature = await landed({ kind });
    buyTx({ sideMint: noMint, dollarsIn: 2n * DOLLAR, tokensOut: 3n * DOLLAR, receipt: 20_000n });
    fake.tx!.dropArrays = true;
    expect(await bookLanded(signature)).toEqual({ state: "landed", kind });
    expect((await tradeOf(signature)).state).toBe("landed");
    expect(await accruals()).toEqual([]);
  });

  it("a picked-side account with no 'before' entry that did exist before (lamports) holds the trade", async () => {
    const signature = await landed();
    const accounts = buyTx({ sideMint: noMint, dollarsIn: 2n * DOLLAR, tokensOut: 3n * DOLLAR, receipt: 20_000n });
    accounts.find((account) => account.index === 4)!.newHere = false;
    expect(await bookLanded(signature)).toEqual({ state: "landed", kind: "buy" });
  });

  it("an entry with the wrong mint at the creator account's own address holds the trade", async () => {
    const signature = await landed();
    const accounts = buyTx({ sideMint: noMint, dollarsIn: 2n * DOLLAR, tokensOut: 3n * DOLLAR, receipt: 20_000n });
    // The account list says position 5 is the creator's test-dollar account; its entries name another mint.
    accounts.find((account) => account.index === 5)!.entryMint = yesMint.toBase58();
    expect(await bookLanded(signature)).toEqual({ state: "landed", kind: "buy" });
    expect(await accruals()).toEqual([]);
  });

  it("a creator receipt above the engine's 1% of the dollars in (a transfer beside the buy) holds; exactly 1% plus a unit of rounding books", async () => {
    // The buyer paid 100 and the creator account got 1 fee + 99 transferred in the same transaction.
    const inflated = await landed();
    buyTx({ sideMint: noMint, dollarsIn: 200n * DOLLAR, tokensOut: 150n * DOLLAR, receipt: 100n * DOLLAR });
    expect(await bookLanded(inflated)).toEqual({ state: "landed", kind: "buy" });
    expect(await accruals()).toEqual([]);
    const exact = await landed();
    buyTx({ sideMint: noMint, dollarsIn: 10n * DOLLAR, tokensOut: 15n * DOLLAR, receipt: 100_001n });
    expect(await bookLanded(exact)).toEqual({ state: "booked", kind: "buy" });
  });

  it("a creator receipt larger than the dollars the buyer paid is impossible for one buy and holds", async () => {
    const signature = await landed();
    buyTx({ sideMint: noMint, dollarsIn: 2n * DOLLAR, tokensOut: 3n * DOLLAR, receipt: 5n * DOLLAR });
    expect(await bookLanded(signature)).toEqual({ state: "landed", kind: "buy" });
    expect(await accruals()).toEqual([]);
  });

  it("a transaction the node cannot return yet stays landed; asked again, it books", async () => {
    const signature = await landed();
    expect(await bookLanded(signature)).toEqual({ state: "landed", kind: "buy" });
    buyTx({ sideMint: noMint, dollarsIn: 10n * DOLLAR, tokensOut: 30n * DOLLAR, receipt: 100_000n });
    expect(await bookLanded(signature)).toEqual({ state: "booked", kind: "buy" });
  });

  it("a lagging primary that has not got the transaction hands the read to the backup, which books it", async () => {
    const signature = await landed();
    buyTx({ sideMint: noMint, dollarsIn: 10n * DOLLAR, tokensOut: 30n * DOLLAR, receipt: 100_000n });
    fake.lagging.add("primary");
    expect(await bookLanded(signature)).toEqual({ state: "booked", kind: "buy" });
    expect(fake.reads).toBe(2);
    // Neither node has it: the trade stays landed for the next sweep, nothing booked.
    const second = await landed();
    fake.lagging.add("backup");
    expect(await bookLanded(second)).toEqual({ state: "landed", kind: "buy" });
  });

  it("a primary that returns the transaction without its balances hands the read to the backup, which books it", async () => {
    const signature = await landed();
    buyTx({ sideMint: noMint, dollarsIn: 10n * DOLLAR, tokensOut: 30n * DOLLAR, receipt: 100_000n });
    fake.bare.add("primary");
    expect(await bookLanded(signature)).toEqual({ state: "booked", kind: "buy" });
    expect(fake.reads).toBe(2);
    // Both nodes bare: nothing to book from, the trade stays landed for the next sweep.
    const second = await landed();
    fake.bare.add("backup");
    expect(await bookLanded(second)).toEqual({ state: "landed", kind: "buy" });
  });

  it("a node that shows the transaction failed leaves it landed", async () => {
    const signature = await landed();
    buyTx({ sideMint: noMint, dollarsIn: 10n * DOLLAR, tokensOut: 30n * DOLLAR, receipt: 100_000n });
    fake.tx!.err = { InstructionError: [1, { Custom: 1 }] };
    expect(await bookLanded(signature)).toEqual({ state: "landed", kind: "buy" });
    expect(await accruals()).toEqual([]);
  });

  it("a trade not landed is answered as it stands and never read from the chain", async () => {
    const signature = await landed();
    await fake.client.predictTrade.update({ where: { signature }, data: { state: "pending" } });
    expect(await bookLanded(signature)).toEqual({ state: "pending", kind: "buy" });
    expect(fake.reads).toBe(0);
    expect(await bookLanded("unknown-signature")).toBeNull();
  });
});

describe("the referral gate (a real owner who is not the trader)", () => {
  it("binds the code at the wallet's first booked buy and never rebinds it", async () => {
    const first = await landed({ side: "yes", refCode: "sharer01" });
    buyTx({ sideMint: yesMint, dollarsIn: 100n * DOLLAR, tokensOut: 150n * DOLLAR, receipt: 1n * DOLLAR });
    await bookLanded(first);
    const second = await landed({ side: "yes", refCode: "someoneelse" });
    await bookLanded(second);
    expect(await fake.client.predictReferral.findMany({ select: { wallet: true, code: true } })).toEqual([{ wallet: wallet.toBase58(), code: "sharer01" }]);
    expect((await accruals()).filter((row) => row.kind === "referral").map((row) => row.beneficiary)).toEqual(["ref:sharer01", "ref:sharer01"]);
    expect(fake.referrerAsked).toEqual(["sharer01"]);
  });

  it.each(["unknown", "self", "same_x"] as const)("a code refused as %s binds nothing and books no referral; PNL keeps that share", async (reason) => {
    fake.referrer = { ok: false, reason };
    const signature = await landed({ refCode: "badcode1" });
    buyTx({ sideMint: noMint, dollarsIn: 1_000n * DOLLAR, tokensOut: 3_100n * DOLLAR, receipt: 10n * DOLLAR });
    expect(await bookLanded(signature)).toEqual({ state: "booked", kind: "buy" });
    expect(await fake.client.predictReferral.count()).toBe(0);
    expect(await accruals()).toEqual([
      { kind: "pnl", beneficiary: "pnl", amountMicro: 5_000_000n },
      { kind: "trader", beneficiary: TRADER_A, amountMicro: 2_500_000n },
      { kind: "trader", beneficiary: TRADER_B, amountMicro: 2_500_000n },
    ]);
  });

  it("a code that arrives only after the wallet's first booked buy binds nothing", async () => {
    const first = await landed({ side: "yes" });
    buyTx({ sideMint: yesMint, dollarsIn: 100n * DOLLAR, tokensOut: 150n * DOLLAR, receipt: 1n * DOLLAR });
    await bookLanded(first);
    const later = await landed({ side: "yes", refCode: "latecomer" });
    await bookLanded(later);
    expect(await fake.client.predictReferral.count()).toBe(0);
    expect(fake.referrerAsked).toEqual([]);
  });
});

describe("a sell is booked once, only from the finalized transaction's own balances", () => {
  // Ten NO shares the curve pays 7.75 for: the engine keeps 2% (0.155), half of it (0.0775) to the creator account.
  const SALE = { sharesIn: 10n * DOLLAR, dollarsOut: 7_595_000n, receipt: 77_500n };

  it.each([false, true])("books shares in, dollars out and the creator's receipt, split like a buy's (dollar account new here: %s)", async (dollarsNew) => {
    const signature = await landed({ kind: "sell" });
    sellTx({ sideMint: noMint, ...SALE, dollarsNew });
    expect(await bookLanded(signature)).toEqual({ state: "booked", kind: "sell" });
    // The wallet's change as a buyer counts it: shares in as negative tokens out, dollars out as negative dollars in.
    expect(await tradeOf(signature)).toMatchObject({ state: "booked", tokensOutMicro: -10n * DOLLAR, usdcInMicro: -7_595_000n, creatorReceiptMicro: 77_500n, slot: 333n });
    const rows = await accruals();
    expect(rows).toEqual([
      { kind: "pnl", beneficiary: "pnl", amountMicro: 38_750n },
      { kind: "trader", beneficiary: TRADER_A, amountMicro: 19_375n },
      { kind: "trader", beneficiary: TRADER_B, amountMicro: 19_375n },
    ]);
    expect(rows.reduce((sum, row) => sum + row.amountMicro, 0n)).toBe(77_500n);
    // Once per signature: asked again, nothing more is read or written.
    expect(await bookLanded(signature)).toEqual({ state: "booked", kind: "sell" });
    expect(await accruals()).toHaveLength(3);
    expect(fake.reads).toBe(1);
  });

  it("never binds a referral, even with a code on the row", async () => {
    const signature = await landed({ kind: "sell", refCode: "sharer01" });
    sellTx({ sideMint: noMint, ...SALE });
    expect(await bookLanded(signature)).toEqual({ state: "booked", kind: "sell" });
    expect(await fake.client.predictReferral.count()).toBe(0);
    expect(fake.referrerAsked).toEqual([]);
    expect((await accruals()).some((row) => row.kind === "referral")).toBe(false);
  });

  it("holds without proof: no 'before' entry for the sold shares, no entries for the dollars, or none at all", async () => {
    const noShares = await landed({ kind: "sell" });
    sellTx({ sideMint: noMint, ...SALE })[1]!.before = null;
    expect(await bookLanded(noShares)).toEqual({ state: "landed", kind: "sell" });
    const noDollars = await landed({ kind: "sell" });
    const accounts = sellTx({ sideMint: noMint, ...SALE });
    fake.tx!.accounts = accounts.filter((account) => account.index !== 3);
    expect(await bookLanded(noDollars)).toEqual({ state: "landed", kind: "sell" });
    const bare = await landed({ kind: "sell" });
    sellTx({ sideMint: noMint, ...SALE });
    fake.tx!.dropArrays = true;
    expect(await bookLanded(bare)).toEqual({ state: "landed", kind: "sell" });
    expect(await accruals()).toEqual([]);
  });

  it("holds the impossible: shares that rose, more dollars than shares, a receipt beyond 1% of the curve's payout; exactly 1% plus a unit books", async () => {
    const rose = await landed({ kind: "sell" });
    sellTx({ sideMint: noMint, ...SALE, sharesIn: -SALE.sharesIn });
    expect(await bookLanded(rose)).toEqual({ state: "landed", kind: "sell" });
    const overpaid = await landed({ kind: "sell" });
    sellTx({ sideMint: noMint, sharesIn: 5n * DOLLAR, dollarsOut: 5n * DOLLAR + 1n, receipt: 0n });
    expect(await bookLanded(overpaid)).toEqual({ state: "landed", kind: "sell" });
    const inflated = await landed({ kind: "sell" });
    sellTx({ sideMint: noMint, ...SALE, receipt: 77_502n });
    expect(await bookLanded(inflated)).toEqual({ state: "landed", kind: "sell" });
    expect(await accruals()).toEqual([]);
    const exact = await landed({ kind: "sell" });
    sellTx({ sideMint: noMint, ...SALE, receipt: 77_501n });
    expect(await bookLanded(exact)).toEqual({ state: "booked", kind: "sell" });
  });

  it("a sell the node shows failed, or one not landed yet, is never booked", async () => {
    const failed = await landed({ kind: "sell" });
    sellTx({ sideMint: noMint, ...SALE });
    fake.tx!.err = { InstructionError: [4, { Custom: 6003 }] };
    expect(await bookLanded(failed)).toEqual({ state: "landed", kind: "sell" });
    const pending = await landed({ kind: "sell" });
    await fake.client.predictTrade.update({ where: { signature: pending }, data: { state: "pending" } });
    expect(await bookLanded(pending)).toEqual({ state: "pending", kind: "sell" });
    expect(await accruals()).toEqual([]);
  });
});

describe("a claim", () => {
  it("books the test dollars paid into an account the claim created; the closed outcome accounts are not needed", async () => {
    const signature = await landed({ kind: "claim" });
    fake.tx = {
      slot: 400, blockTime: 1_765_100_000, err: null, withKeys: true,
      accounts: [
        { index: 2, owner: wallet.toBase58(), mint: TEST_USDC_MINT, before: null, after: 3_100n * DOLLAR, newHere: true },
        { index: 3, owner: wallet.toBase58(), mint: noMint.toBase58(), before: 3_100n * DOLLAR, after: null },
      ],
    };
    expect(await bookLanded(signature)).toEqual({ state: "booked", kind: "claim" });
    expect(await tradeOf(signature)).toMatchObject({ state: "booked", claimPaidMicro: 3_100n * DOLLAR });
    expect(await accruals()).toEqual([]);
  });

  it("a claim whose test-dollar account has no entries holds", async () => {
    const signature = await landed({ kind: "claim" });
    fake.tx = { slot: 400, blockTime: 1_765_100_000, err: null, withKeys: true, accounts: [{ index: 3, owner: wallet.toBase58(), mint: noMint.toBase58(), before: 3_100n * DOLLAR, after: null }] };
    expect(await bookLanded(signature)).toEqual({ state: "landed", kind: "claim" });
  });
});

describe("evidenceOf (pure)", () => {
  it("never sums two positions of one owner and mint: without an account list that is no proof", () => {
    const usdc = new PublicKey(TEST_USDC_MINT);
    const balance = (accountIndex: number, amount: string) => ({ accountIndex, mint: TEST_USDC_MINT, owner: wallet.toBase58(), uiTokenAmount: { amount, decimals: 6, uiAmount: null, uiAmountString: "" } });
    const evidence = evidenceOf({
      slot: 1, blockTime: null, transaction: {} as never,
      meta: { err: null, fee: 5_000, preBalances: [1, 1], postBalances: [1, 1], preTokenBalances: [balance(0, "7"), balance(1, "3")], postTokenBalances: [balance(0, "1"), balance(1, "3")] },
    } as never);
    expect(evidence.change({ owner: wallet, mint: usdc, existedBefore: true })).toBeNull();
    expect(evidence.failed).toBe(false);
    expect(evidence.blockTime).toBeNull();
  });
});
