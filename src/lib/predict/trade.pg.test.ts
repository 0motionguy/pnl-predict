import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "@/generated/prisma/client";
import { DEVNET_GENESIS_HASH, MIN_SELL_SHARES_MICRO, TEST_USDC_MINT } from "@/lib/predict/contract";

/**
 * THE TRADE CALLS ON A REAL POSTGRES (PGlite) WITH A SCRIPTED NODE: a quote
 * is refused after the close, past a quarter of the seed and below a dollar; a build is recorded before its bytes leave,
 * refused without the dollars or below the visitor's minimum, and its bytes pass the relay's own check once the visitor
 * signed them (and fail it when changed); a claim only after the chain holds the result; status answers `landed` as
 * pending and books it; positions read the chain once and fall back to the booked figures. And the fund wallet's SOL:
 * PNL pays a new wallet's account rent only within lasting rations, a wallet
 * holding SOL pays its own, picks pause below the fund floor and while the switch is claims-only, claims never do, and
 * a minimum far below the estimate is refused.
 */

vi.mock("server-only", () => ({}));

const fake = vi.hoisted(() => ({
  client: null as unknown as PrismaClient,
  fund: null as unknown as import("@solana/web3.js").Keypair,
  market: null as null | import("./engine").EngineMarket,
  /** Token account address -> amount; an absent address does not exist. */
  balances: new Map<string, bigint>(),
  nodeOk: true,
  /** What the wall says it saw the node answer (wall.ts `walledGenesis`): null for a node it never passed. */
  genesis: "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG" as string | null,
  reads: 0,
  marketReads: 0,
  settled: null as null | { state: string; kind: string },
  booked: null as null | { state: string; kind: string },
  bookCalls: 0,
  /** The fund wallet's SOL, and any wallet's own SOL (address -> lamports). */
  fundLamports: 2_000_000_000,
  sol: new Map<string, number>(),
  claimsOnly: false,
}));

vi.mock("@/lib/db", () => ({ db: () => fake.client }));
vi.mock("@/lib/observability/log", () => ({ log: () => undefined }));
vi.mock("./port/keys", () => ({ predictKey: (role: string) => (role === "fund" ? fake.fund : null), forgetPredictKeys: () => undefined }));
vi.mock("./engine", async (original) => ({
  ...(await original<typeof import("./engine")>()),
  readMarket: async () => {
    fake.marketReads += 1;
    return fake.market;
  },
}));
vi.mock("./send", () => ({ settlePending: async () => fake.settled }));
vi.mock("./port/switches", () => ({ readPredictSwitch: async () => ({ on: new Set(["trade", "worker"]), unknown: false, unbooked: false, claimsOnly: fake.claimsOnly }) }));
vi.mock("./book", () => ({
  bookLanded: async () => {
    fake.bookCalls += 1;
    return fake.booked;
  },
}));
vi.mock("./wall", async (original) => {
  const actual = await original<typeof import("./wall")>();
  const web3 = await import("@solana/web3.js");
  const spl = await import("@solana/spl-token");
  const tokenAccount = (amount: bigint) => {
    const data = Buffer.alloc(spl.ACCOUNT_SIZE);
    spl.AccountLayout.encode(
      {
        mint: web3.PublicKey.default, owner: web3.PublicKey.default, amount, delegateOption: 0, delegate: web3.PublicKey.default, state: 1,
        isNativeOption: 0, isNative: 0n, delegatedAmount: 0n, closeAuthorityOption: 0, closeAuthority: web3.PublicKey.default,
      },
      data,
    );
    return { data, owner: spl.TOKEN_PROGRAM_ID, lamports: 2_039_280, executable: false, rentEpoch: 0 };
  };
  const infoOf = (address: import("@solana/web3.js").PublicKey) => {
    const lamports = fake.sol.get(address.toBase58());
    if (lamports !== undefined) return { data: Buffer.alloc(0), owner: web3.SystemProgram.programId, lamports, executable: false, rentEpoch: 0 };
    const amount = fake.balances.get(address.toBase58());
    return amount === undefined ? null : tokenAccount(amount);
  };
  const blockhash = web3.Keypair.generate().publicKey.toBase58();
  const connection = {
    getAccountInfo: async (address: import("@solana/web3.js").PublicKey) => {
      fake.reads += 1;
      return infoOf(address);
    },
    getMultipleAccountsInfo: async (addresses: import("@solana/web3.js").PublicKey[]) => {
      fake.reads += 1;
      return addresses.map(infoOf);
    },
    getLatestBlockhash: async () => ({ blockhash, lastValidBlockHeight: 5_000 }),
    getBalance: async () => fake.fundLamports,
  };
  return {
    ...actual,
    walledGenesis: () => fake.genesis,
    withDevnet: async <T,>(_purpose: string, call: (connection: never) => Promise<T>) => {
      if (!fake.nodeOk) return { ok: false, reason: "node_unanswered" };
      try {
        return { ok: true, value: await call(connection as never) };
      } catch (error) {
        return { ok: false, reason: "node_unanswered", error };
      }
    },
  };
});

vi.stubEnv("PNL_PREDICT_RELAY_SECRET", "predict-relay-secret-for-tests-only-0123456789");

const { buildTrade, forgetMarketReads, positionsOf, quoteTrade, tradeStatus } = await import("./trade");
const { checkSigned, messageHashOf } = await import("./relay");
const { PROGRAM, swapOf } = await import("./engine");

const DOLLAR = 1_000_000n;
const WHO = { caller: "caller-a", network: "network-a" };
const RENT = 2_039_280n;
const NOW = new Date("2026-12-05T15:00:00Z");
const NOW_S = Math.floor(NOW.getTime() / 1000);
let pg: PGlite;
let server: PGLiteSocketServer;
let visitor: Keypair;
let authority: PublicKey;
let yesMint: PublicKey;
let noMint: PublicKey;

const ata = (mint: PublicKey | string, owner: PublicKey) => getAssociatedTokenAddressSync(typeof mint === "string" ? new PublicKey(mint) : mint, owner, true).toBase58();
/** The wallet passed the fund call's human check (every funding row follows one), at `at`. */
const humanChecked = (wallet: PublicKey, at = new Date(NOW.getTime() - 60_000)) =>
  fake.client.predictFunding.create({ data: { wallet: wallet.toBase58(), walletKind: "demo", callerHash: "caller-a", networkHash: "network-a", source: "faucet", amountMicro: 0n, state: "already", createdAt: at } });
/** A pick the wallet made in market m1 through PNL. */
const pickedHere = (wallet: PublicKey, state = "booked") =>
  fake.client.predictTrade.create({ data: { marketId: "m1", kind: "buy", wallet: wallet.toBase58(), walletKind: "demo", side: "no", state, createdAt: new Date(NOW.getTime() - 3_600_000) } });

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
  await pg.exec(`DELETE FROM "PredictTrade"; DELETE FROM "PredictDecision"; DELETE FROM "PredictMarket"; DELETE FROM "PredictFunding"`);
  forgetMarketReads();
  fake.fund = Keypair.generate();
  visitor = Keypair.generate();
  authority = Keypair.generate().publicKey;
  yesMint = Keypair.generate().publicKey;
  noMint = Keypair.generate().publicKey;
  fake.nodeOk = true;
  fake.genesis = DEVNET_GENESIS_HASH;
  fake.reads = 0;
  fake.marketReads = 0;
  fake.balances = new Map([[ata(TEST_USDC_MINT, visitor.publicKey), 500n * DOLLAR]]);
  fake.settled = null;
  fake.booked = null;
  fake.bookCalls = 0;
  fake.fundLamports = 2_000_000_000;
  fake.sol = new Map();
  fake.claimsOnly = false;
  await humanChecked(visitor.publicKey);
  const address = Keypair.generate().publicKey;
  // An hour before its end, accrued now, YES at about 0.8 (engine.test.ts's skewed market).
  fake.market = {
    address, authority, yesMint, noMint, endTs: NOW_S + 3_600, lastAccrualTs: NOW_S, resolved: false, winningSide: 0,
    reserveYes: 6_701_000, reserveNo: 57_198_000, lZero: 1_000_000, totalLpShares: 1n,
  };
  await fake.client.predictMarket.create({
    data: {
      id: "m1", slug: "a-vs-b", category: "trader_vs", template: "head_to_head", question: "Will A out-earn B?", yesLabel: "Yes", noLabel: "No",
      subjects: [], rules: {}, beneficiaries: [], status: "open",
      opensAt: new Date(NOW.getTime() - 3_600_000), closesAt: new Date(NOW.getTime() + 1_800_000), measureFrom: new Date(NOW.getTime() + 1_800_000),
      observesAt: new Date(NOW.getTime() + 88_200_000), resolvesAfter: new Date(NOW.getTime() + 88_200_000),
      engineMarketId: 7n, marketAddress: address.toBase58(), yesMint: yesMint.toBase58(), noMint: noMint.toBase58(),
      authority: authority.toBase58(), seedMicro: 200n * DOLLAR, initialPriceBps: 5_000, createdBy: "test",
    },
  });
});

describe("quote", () => {
  it("prices a pick from the chain now: the picked side's prices, the 2% fee, PNL paying the network fee", async () => {
    const answer = await quoteTrade({ market: "m1", side: "no", amount: (10n * DOLLAR).toString() }, NOW);
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.value).toMatchObject({ market: "m1", side: "no", amountIn: "10000000", fee: "200000", maxLoss: "10000000", networkCost: { paidBy: "pnl" } });
    expect(answer.value.priceBefore).toBeCloseTo(0.2, 2);
    expect(BigInt(answer.value.tokensOut)).toBeGreaterThan(BigInt(answer.value.minOut));
    // The slug works as the id.
    expect((await quoteTrade({ market: "a-vs-b", side: "no", amount: "10000000" }, NOW)).ok).toBe(true);
  });

  it.each([
    ["a pick below one test dollar", "999999", "amount_too_small"],
    ["a pick above a quarter of the seed", (50n * DOLLAR + 1n).toString(), "amount_too_large"],
  ])("refuses %s", async (_what, amount, code) => {
    expect(await quoteTrade({ market: "m1", side: "yes", amount }, NOW)).toEqual({ ok: false, code });
  });

  it("refuses after the close, by the stored close or by the chain's end", async () => {
    expect(await quoteTrade({ market: "m1", side: "yes", amount: "10000000" }, new Date(NOW.getTime() + 1_800_000))).toEqual({ ok: false, code: "market_not_open" });
    fake.market = { ...fake.market!, endTs: NOW_S };
    forgetMarketReads();
    expect(await quoteTrade({ market: "m1", side: "yes", amount: "10000000" }, NOW)).toEqual({ ok: false, code: "market_not_open" });
  });

  it("never trades a market whose chain account disagrees with the stored one, or one not on chain", async () => {
    fake.market = { ...fake.market!, authority: Keypair.generate().publicKey };
    expect(await quoteTrade({ market: "m1", side: "yes", amount: "10000000" }, NOW)).toEqual({ ok: false, code: "market_not_found" });
    forgetMarketReads();
    fake.market = null;
    expect(await quoteTrade({ market: "m1", side: "yes", amount: "10000000" }, NOW)).toEqual({ ok: false, code: "market_not_found" });
    expect(await quoteTrade({ market: "nope", side: "yes", amount: "10000000" }, NOW)).toEqual({ ok: false, code: "market_not_found" });
  });

  it("shares one market read across presses for a few seconds", async () => {
    for (let press = 0; press < 5; press += 1) await quoteTrade({ market: "m1", side: "yes", amount: "10000000" }, NOW);
    expect(fake.marketReads).toBe(1);
    forgetMarketReads();
    await quoteTrade({ market: "m1", side: "yes", amount: "10000000" }, NOW);
    expect(fake.marketReads).toBe(2);
  });

  it("without a Devnet node, says so and never answers a price", async () => {
    fake.nodeOk = false;
    expect(await quoteTrade({ market: "m1", side: "yes", amount: "10000000" }, NOW)).toEqual({ ok: false, code: "refused_by_network" });
  });
});

describe("build a buy", () => {
  type Buy = Extract<Parameters<typeof buildTrade>[0], { action: "buy" }>;
  /** A buy at the minimum the ticket's own quote proposed (1% under the estimate). */
  const buy = async (over: Partial<Buy> = {}, who: { caller: string; network: string; sessionWallet?: string | null } = WHO) => {
    const quote = await quoteTrade({ market: "m1", side: over.side ?? "no", amount: over.amount ?? "10000000" }, NOW);
    const minOut = quote.ok ? quote.value.minOut : "1";
    return buildTrade({ action: "buy", market: "m1", side: "no", amount: "10000000", minOut, wallet: visitor.publicKey.toBase58(), walletKind: "demo", ...over } as Buy, who, NOW);
  };

  it("records the build before the bytes leave, and the visitor's signature over those bytes passes the relay's check", async () => {
    const answer = await buy({ ref: "sharer01" });
    if (!answer.ok) throw new Error(answer.code);
    const transaction = VersionedTransaction.deserialize(Buffer.from(answer.value.transaction, "base64"));
    // PNL's fund wallet pays; the visitor is the one other signer.
    expect(transaction.message.staticAccountKeys[0]!.equals(fake.fund.publicKey)).toBe(true);
    expect(transaction.message.header.numRequiredSignatures).toBe(2);
    const row = await fake.client.predictTrade.findUniqueOrThrow({ where: { messageHash: messageHashOf(transaction.message.serialize()) } });
    expect(row).toMatchObject({
      kind: "buy", state: "built", wallet: visitor.publicKey.toBase58(), walletKind: "demo", side: "no", amountInMicro: 10n * DOLLAR, minOutMicro: BigInt(answer.value.quote!.minOut),
      refCode: "sharer01", lastValidBlockHeight: 5_000n, signature: null, callerHash: "caller-a", networkHash: "network-a", rentLamports: 2n * RENT,
      signedIn: false,
    });
    expect(answer.value.lastValidBlockHeight).toBe(5_000);
    // Stamped with the network and the genesis hash the wall saw the node answer: the ticket signs nothing else.
    expect([answer.value.network, answer.value.genesisHash]).toEqual(["solana:devnet", DEVNET_GENESIS_HASH]);

    transaction.sign([visitor]);
    const signed = Buffer.from(transaction.serialize()).toString("base64");
    const checked = checkSigned(signed, answer.value.tag);
    expect(checked.ok).toBe(true);
    if (checked.ok) expect(checked.value.wallet).toBe(visitor.publicKey.toBase58());

    // A changed message (here another blockhash, the visitor's signature kept) kills the tag.
    const altered = VersionedTransaction.deserialize(Buffer.from(signed, "base64"));
    altered.message.recentBlockhash = Keypair.generate().publicKey.toBase58();
    expect(checkSigned(Buffer.from(altered.serialize()).toString("base64"), answer.value.tag)).toEqual({ ok: false, reason: "not_prepared_here" });
    // Bytes that are not a transaction at all are refused before anything else is read.
    const cut = Buffer.from(signed, "base64");
    cut[cut.length - 1] ^= 1;
    expect(checkSigned(cut.toString("base64"), answer.value.tag)).toEqual({ ok: false, reason: "not_a_transaction" });
  });

  it("builds nothing on a node the wall never passed (no Devnet genesis to stamp), and records nothing", async () => {
    fake.genesis = null;
    expect(await buy()).toEqual({ ok: false, code: "not_devnet" });
    expect(await fake.client.predictTrade.count()).toBe(0);
  });

  it("marks a build signed in only when the PNL session is the wallet it builds for (the report's accounts)", async () => {
    const signedInFor = async (sessionWallet: string | null, amount: string) => {
      const answer = await buy({ amount }, { ...WHO, sessionWallet });
      if (!answer.ok) throw new Error(answer.code);
      const transaction = VersionedTransaction.deserialize(Buffer.from(answer.value.transaction, "base64"));
      return (await fake.client.predictTrade.findUniqueOrThrow({ where: { messageHash: messageHashOf(transaction.message.serialize()) } })).signedIn;
    };
    expect(await signedInFor(visitor.publicKey.toBase58(), "10000000")).toBe(true);
    expect(await signedInFor(Keypair.generate().publicKey.toBase58(), "11000000")).toBe(false);
    expect(await signedInFor(null, "12000000")).toBe(false);
  });

  it("refuses a wallet without the test dollars, below the visitor's minimum, and the fund wallet itself", async () => {
    fake.balances.set(ata(TEST_USDC_MINT, visitor.publicKey), 9n * DOLLAR);
    expect(await buy()).toEqual({ ok: false, code: "not_enough_funds" });
    fake.balances.delete(ata(TEST_USDC_MINT, visitor.publicKey));
    expect(await buy()).toEqual({ ok: false, code: "not_enough_funds" });
    fake.balances.set(ata(TEST_USDC_MINT, visitor.publicKey), 500n * DOLLAR);
    expect(await buy({ minOut: "999999999999" })).toEqual({ ok: false, code: "price_moved" });
    expect(await buy({ wallet: fake.fund.publicKey.toBase58() })).toEqual({ ok: false, code: "invalid_request" });
    expect(await fake.client.predictTrade.count()).toBe(0);
  });

  it("refuses after the close and past the seed's quarter, and builds nothing without a relay secret", async () => {
    expect(await buildTrade({ action: "buy", market: "m1", side: "no", amount: "10000000", minOut: "1", wallet: visitor.publicKey.toBase58(), walletKind: "own" }, WHO, new Date(NOW.getTime() + 1_800_000))).toEqual({ ok: false, code: "market_not_open" });
    expect(await buy({ amount: (51n * DOLLAR).toString() })).toEqual({ ok: false, code: "amount_too_large" });
    vi.stubEnv("PNL_PREDICT_RELAY_SECRET", "");
    const { resetPredictEnv } = await import("./port/env");
    resetPredictEnv();
    try {
      expect(await buy()).toEqual({ ok: false, code: "switched_off" });
    } finally {
      vi.stubEnv("PNL_PREDICT_RELAY_SECRET", "predict-relay-secret-for-tests-only-0123456789");
      resetPredictEnv();
    }
    expect(await fake.client.predictTrade.count()).toBe(0);
  });

  it("the same message built twice in one blockhash is one row; never one carrying another referral code or wallet kind", async () => {
    const first = await buy({ ref: "sharer01" });
    const second = await buy({ ref: "sharer01" });
    if (!first.ok || !second.ok) throw new Error("build refused");
    expect(second.value.transaction).toBe(first.value.transaction);
    expect(await fake.client.predictTrade.count()).toBe(1);
    expect(await buy({ ref: "planted9" })).toEqual({ ok: false, code: "expired" });
    expect(await buy({ ref: "sharer01", walletKind: "own" })).toEqual({ ok: false, code: "expired" });
    expect(await fake.client.predictTrade.findFirstOrThrow()).toMatchObject({ refCode: "sharer01", walletKind: "demo" });
  });

  it("pays a pick's fee only for a wallet that passed the human check in the last week", async () => {
    const stranger = Keypair.generate();
    fake.balances.set(ata(TEST_USDC_MINT, stranger.publicKey), 500n * DOLLAR);
    expect(await buy({ wallet: stranger.publicKey.toBase58() })).toEqual({ ok: false, code: "check_needed" });
    await humanChecked(stranger.publicKey, new Date(NOW.getTime() - 8 * 24 * 3_600_000));
    expect(await buy({ wallet: stranger.publicKey.toBase58() })).toEqual({ ok: false, code: "check_needed" });
    expect(await fake.client.predictTrade.count()).toBe(0);
    await humanChecked(stranger.publicKey, new Date(NOW.getTime() - 6 * 24 * 3_600_000));
    expect((await buy({ wallet: stranger.publicKey.toBase58() })).ok).toBe(true);
  });

  it("refuses a minimum more than 5% under today's estimate (the server's own price guard)", async () => {
    const quote = await quoteTrade({ market: "m1", side: "no", amount: "10000000" }, NOW);
    if (!quote.ok) throw new Error(quote.code);
    const estimate = BigInt(quote.value.tokensOut);
    expect(await buy({ minOut: "1" })).toEqual({ ok: false, code: "price_moved" });
    expect(await buy({ minOut: ((estimate * 9_400n) / 10_000n).toString() })).toEqual({ ok: false, code: "price_moved" });
    expect((await buy({ minOut: ((estimate * 9_600n) / 10_000n).toString() })).ok).toBe(true);
  });
});

describe("the fund wallet's SOL", () => {
  type Buy = Extract<Parameters<typeof buildTrade>[0], { action: "buy" }>;
  const pick = async (wallet: Keypair, who = WHO) => {
    fake.balances.set(ata(TEST_USDC_MINT, wallet.publicKey), 500n * DOLLAR);
    if ((await fake.client.predictFunding.count({ where: { wallet: wallet.publicKey.toBase58() } })) === 0) await humanChecked(wallet.publicKey);
    const quote = await quoteTrade({ market: "m1", side: "yes", amount: "10000000" }, NOW);
    if (!quote.ok) throw new Error(quote.code);
    return buildTrade({ action: "buy", market: "m1", side: "yes", amount: "10000000", minOut: quote.value.minOut, wallet: wallet.publicKey.toBase58(), walletKind: "demo" } as Buy, who, NOW);
  };
  const payerOfAccounts = (base64: string) => {
    const transaction = VersionedTransaction.deserialize(Buffer.from(base64, "base64"));
    const keys = transaction.message.staticAccountKeys;
    return transaction.message.compiledInstructions
      .filter((instruction) => keys[instruction.programIdIndex]!.toBase58() === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")
      .map((instruction) => keys[instruction.accountKeyIndexes[0]!]!.toBase58());
  };
  /** A pick PNL already paid rent for, as the ration counts it. */
  const paidPick = (over: { callerHash?: string; networkHash?: string; state?: string; createdAt?: Date } = {}) =>
    fake.client.predictTrade.create({
      data: {
        marketId: "m1", kind: "buy", wallet: Keypair.generate().publicKey.toBase58(), walletKind: "demo", side: "yes", state: over.state ?? "booked",
        callerHash: over.callerHash ?? "caller-x", networkHash: over.networkHash ?? "network-x", rentLamports: 2n * RENT, createdAt: over.createdAt ?? new Date(NOW.getTime() - 60_000),
        // Sent a few seconds after it was built, unless it never was.
        sentAt: (over.state ?? "booked") === "built" ? null : new Date((over.createdAt ?? new Date(NOW.getTime() - 60_000)).getTime() + 5_000),
      },
    });

  it("PNL pays a new wallet's two outcome accounts; a wallet holding the SOL pays its own; existing accounts cost nothing", async () => {
    const fresh = Keypair.generate();
    const paid = await pick(fresh);
    if (!paid.ok) throw new Error(paid.code);
    expect(payerOfAccounts(paid.value.transaction)).toEqual([fake.fund.publicKey.toBase58(), fake.fund.publicKey.toBase58()]);
    expect((await fake.client.predictTrade.findFirstOrThrow({ where: { wallet: fresh.publicKey.toBase58() } })).rentLamports).toBe(2n * RENT);

    const rich = Keypair.generate();
    fake.sol.set(rich.publicKey.toBase58(), 10_000_000);
    const own = await pick(rich);
    if (!own.ok) throw new Error(own.code);
    expect(payerOfAccounts(own.value.transaction)).toEqual([rich.publicKey.toBase58(), rich.publicKey.toBase58()]);
    expect((await fake.client.predictTrade.findFirstOrThrow({ where: { wallet: rich.publicKey.toBase58() } })).rentLamports).toBe(0n);
    // Its signed bytes pass the relay's check: the wallet may pay rent, the fund wallet pays only the fee.
    const transaction = VersionedTransaction.deserialize(Buffer.from(own.value.transaction, "base64"));
    transaction.sign([rich]);
    expect(checkSigned(Buffer.from(transaction.serialize()).toString("base64"), own.value.tag).ok).toBe(true);

    const back = Keypair.generate();
    fake.balances.set(ata(yesMint, back.publicKey), 0n);
    fake.balances.set(ata(noMint, back.publicKey), 0n);
    const again = await pick(back);
    if (!again.ok) throw new Error(again.code);
    expect((await fake.client.predictTrade.findFirstOrThrow({ where: { wallet: back.publicKey.toBase58() } })).rentLamports).toBe(0n);
  });

  it("rations the picks PNL pays rent for, per caller a day, from lasting rows; the refused build leaves no row to send", async () => {
    for (let n = 0; n < 10; n += 1) await paidPick({ callerHash: "caller-a", networkHash: `network-${n}` });
    const refused = Keypair.generate();
    expect(await pick(refused)).toEqual({ ok: false, code: "pick_limit" });
    expect(await fake.client.predictTrade.count({ where: { wallet: refused.publicKey.toBase58() } })).toBe(0);
    // Another caller still picks; a wallet holding its own SOL is never rationed.
    expect((await pick(Keypair.generate(), { caller: "caller-b", network: "network-b" })).ok).toBe(true);
    const rich = Keypair.generate();
    fake.sol.set(rich.publicKey.toBase58(), 10_000_000);
    expect((await pick(rich)).ok).toBe(true);
  });

  it("counts only rows that can still land or did: failed ones, built ones past their blockhash and yesterday's do not", async () => {
    for (let n = 0; n < 4; n += 1) await paidPick({ callerHash: "caller-a", state: "failed" });
    for (let n = 0; n < 4; n += 1) await paidPick({ callerHash: "caller-a", state: "built", createdAt: new Date(NOW.getTime() - 5 * 60_000) });
    for (let n = 0; n < 4; n += 1) await paidPick({ callerHash: "caller-a", createdAt: new Date(NOW.getTime() - 25 * 3_600_000) });
    expect((await pick(Keypair.generate())).ok).toBe(true);
  });

  it("builds nobody sends never fill everybody's hour: only a caller's and a network's own builds hold their places", async () => {
    for (let n = 0; n < 40; n += 1) await paidPick({ callerHash: `idle-${n}`, networkHash: `idle-net-${n}`, state: "built", createdAt: new Date(NOW.getTime() - 30_000) });
    expect((await pick(Keypair.generate(), { caller: "caller-z", network: "network-z" })).ok).toBe(true);
  });

  it("rations per network a day, and over everybody an hour from picks actually sent", async () => {
    for (let n = 0; n < 30; n += 1) await paidPick({ callerHash: `caller-${n}`, networkHash: "network-a" });
    expect(await pick(Keypair.generate())).toEqual({ ok: false, code: "pick_limit" });
    expect(await pick(Keypair.generate(), { caller: "caller-z", network: "network-z" })).toEqual({ ok: false, code: "pick_limit" });
    await pg.exec(`DELETE FROM "PredictTrade"`);
    expect((await pick(Keypair.generate(), { caller: "caller-z", network: "network-z" })).ok).toBe(true);
  });

  it("below the fund floor, and while the switch is claims-only, picks pause; a claim still builds", async () => {
    fake.fundLamports = 400_000_000;
    expect(await quoteTrade({ market: "m1", side: "yes", amount: "10000000" }, NOW)).toEqual({ ok: false, code: "picks_paused" });
    forgetMarketReads();
    fake.fundLamports = 2_000_000_000;
    fake.claimsOnly = true;
    expect(await quoteTrade({ market: "m1", side: "yes", amount: "10000000" }, NOW)).toEqual({ ok: false, code: "picks_paused" });
    expect(await buildTrade({ action: "buy", market: "m1", side: "yes", amount: "10000000", minOut: "9000000", wallet: visitor.publicKey.toBase58(), walletKind: "demo" }, WHO, NOW)).toEqual({ ok: false, code: "picks_paused" });
    fake.market = { ...fake.market!, resolved: true, winningSide: 1 };
    forgetMarketReads();
    fake.fundLamports = 1;
    fake.balances.set(ata(yesMint, visitor.publicKey), 5n * DOLLAR);
    await pickedHere(visitor.publicKey);
    expect((await buildTrade({ action: "claim", market: "m1", wallet: visitor.publicKey.toBase58(), walletKind: "demo" }, WHO, NOW)).ok).toBe(true);
  });
});

describe("build a claim", () => {
  const claim = () => buildTrade({ action: "claim", market: "m1", wallet: visitor.publicKey.toBase58(), walletKind: "own" }, WHO, NOW);

  it("only after the chain holds the result, only for a wallet that picked here through PNL, and only with winning tokens", async () => {
    expect(await claim()).toEqual({ ok: false, code: "not_resolved" });
    fake.market = { ...fake.market!, resolved: true, winningSide: 2 };
    forgetMarketReads();
    // Winning tokens bought elsewhere: PNL pays only the claims of wallets that picked through it.
    fake.balances.set(ata(noMint, visitor.publicKey), 31n * DOLLAR);
    expect(await claim()).toEqual({ ok: false, code: "nothing_to_claim" });
    // A buy discovery found on chain (straight through the engine) is no pick through PNL.
    await fake.client.predictTrade.create({ data: { marketId: "m1", kind: "buy", wallet: visitor.publicKey.toBase58(), walletKind: "direct", side: "no", state: "booked", source: "sweep", signature: "direct-sig" } });
    expect(await claim()).toEqual({ ok: false, code: "nothing_to_claim" });
    await pickedHere(visitor.publicKey, "landed");
    fake.balances.delete(ata(noMint, visitor.publicKey));
    fake.balances.set(ata(yesMint, visitor.publicKey), 30n * DOLLAR);
    expect(await claim()).toEqual({ ok: false, code: "nothing_to_claim" });
    fake.balances.set(ata(noMint, visitor.publicKey), 31n * DOLLAR);
    const answer = await claim();
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.value.quote).toBeNull();
    const row = await fake.client.predictTrade.findFirstOrThrow({ where: { kind: "claim" } });
    // Every account existed: no rent.
    expect(row).toMatchObject({ state: "built", side: "no", amountInMicro: null, wallet: visitor.publicKey.toBase58(), callerHash: "caller-a", networkHash: "network-a", rentLamports: 0n });
  });

  /** The account creates of a built claim, by their payer. */
  const claimPayers = (base64: string) => {
    const transaction = VersionedTransaction.deserialize(Buffer.from(base64, "base64"));
    const keys = transaction.message.staticAccountKeys;
    return transaction.message.compiledInstructions
      .filter((instruction) => keys[instruction.programIdIndex]!.toBase58() === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")
      .map((instruction) => keys[instruction.accountKeyIndexes[0]!]!.toBase58());
  };

  it("pays a claim's missing accounts once per wallet and market; after that only a wallet holding SOL claims, paying its own", async () => {
    fake.market = { ...fake.market!, resolved: true, winningSide: 1 };
    forgetMarketReads();
    await pickedHere(visitor.publicKey);
    // The winning side held, the losing side's account gone: one account to open again, on PNL.
    fake.balances.set(ata(yesMint, visitor.publicKey), 12n * DOLLAR);
    const first = await claim();
    if (!first.ok) throw new Error(first.code);
    const fund = fake.fund.publicKey.toBase58();
    expect(claimPayers(first.value.transaction)).toEqual([fund, fund, fund]);
    expect((await fake.client.predictTrade.findFirstOrThrow({ where: { kind: "claim" } })).rentLamports).toBe(RENT);
    // Again in this market (the first not landed yet, or its accounts closed again): PNL paid once already.
    fake.balances.set(ata(yesMint, visitor.publicKey), 11n * DOLLAR);
    expect(await claim()).toEqual({ ok: false, code: "claim_needs_sol" });
    // A wallet holding the rent pays it itself; PNL pays only the fee.
    fake.sol.set(visitor.publicKey.toBase58(), 10_000_000);
    const own = await claim();
    if (!own.ok) throw new Error(own.code);
    const self = visitor.publicKey.toBase58();
    expect(claimPayers(own.value.transaction)).toEqual([self, self, self]);
    expect(VersionedTransaction.deserialize(Buffer.from(own.value.transaction, "base64")).message.staticAccountKeys[0]!.toBase58()).toBe(fund);
  });
});

describe("sell", () => {
  const TEN = (10n * DOLLAR).toString();
  type Sell = Extract<Parameters<typeof buildTrade>[0], { action: "sell" }>;
  /** A sell of NO shares at the minimum the ticket's own sell quote proposed (1% under the estimate). */
  const sell = async (over: Partial<Sell> = {}, at = NOW) => {
    const quote = await quoteTrade({ market: "m1", side: over.side ?? "no", amount: over.amount ?? TEN, action: "sell" }, at);
    const minOut = quote.ok ? quote.value.minOut : "1";
    return buildTrade({ action: "sell", market: "m1", side: "no", amount: TEN, minOut, wallet: visitor.publicKey.toBase58(), walletKind: "demo", ...over }, WHO, at);
  };
  /** The wallet holds `shares` NO shares and an empty YES account (its test-dollar account is beforeEach's). */
  const holding = (shares: bigint) => {
    fake.balances.set(ata(noMint, visitor.publicKey), shares);
    fake.balances.set(ata(yesMint, visitor.publicKey), 0n);
  };
  const decoded = (base64: string) => VersionedTransaction.deserialize(Buffer.from(base64, "base64"));
  /** The engine instruction's index among the compiled ones. */
  const swapIndex = (transaction: VersionedTransaction) =>
    transaction.message.compiledInstructions.findIndex((instruction) => transaction.message.staticAccountKeys[instruction.programIdIndex]!.equals(PROGRAM));

  it("quotes a sell from the chain now: shares in, dollars out after the 2%, the sold side's prices, PNL paying the fee", async () => {
    const answer = await quoteTrade({ market: "m1", side: "no", amount: TEN, action: "sell" }, NOW);
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.value).toMatchObject({ action: "sell", market: "m1", side: "no", sharesIn: TEN, networkCost: { paidBy: "pnl" } });
    const out = BigInt(answer.value.dollarsOut);
    const fee = BigInt(answer.value.fee);
    // NO stands near 0.2: ten shares pay under two dollars, and the sold side's price falls.
    expect(answer.value.priceBefore).toBeCloseTo(0.2, 2);
    expect(answer.value.priceAfter).toBeLessThan(answer.value.priceBefore);
    expect(out).toBeGreaterThan(DOLLAR);
    expect(out).toBeLessThan(2n * DOLLAR);
    expect(fee).toBe(((out + fee) * 200n) / 10_000n);
    // An hour from the close, 30 s of drift moves the minimum by a hair at most.
    expect(BigInt(answer.value.minOut)).toBeLessThanOrEqual((out * 9_900n) / 10_000n);
    expect(BigInt(answer.value.minOut)).toBeGreaterThan((out * 9_850n) / 10_000n);
    // A buy quote says what it is too.
    const buy = await quoteTrade({ market: "m1", side: "no", amount: TEN }, NOW);
    expect(buy.ok && buy.value.action).toBe("buy");
    // No seed ceiling on a sell (the build holds it to the shares held); dust that pays nothing is refused.
    expect((await quoteTrade({ market: "m1", side: "no", amount: (60n * DOLLAR).toString(), action: "sell" }, NOW)).ok).toBe(true);
    expect(await quoteTrade({ market: "m1", side: "no", amount: "1", action: "sell" }, NOW)).toEqual({ ok: false, code: "amount_too_small" });
    expect(await quoteTrade({ market: "m1", side: "no", amount: TEN, action: "sell" }, new Date(NOW.getTime() + 1_800_000))).toEqual({ ok: false, code: "market_not_open" });
  });

  it("near the close, a minimum allows for the drift of a slow signature", async () => {
    // Trading ends two minutes from now: the minimum is the lower of now's and 30 s later's; the figures shown are now's.
    fake.market = { ...fake.market!, endTs: NOW_S + 120 };
    forgetMarketReads();
    const sale = await quoteTrade({ market: "m1", side: "no", amount: TEN, action: "sell" }, NOW);
    if (!sale.ok) throw new Error(sale.code);
    // NO stands near 0.2 and falls as the liquidity runs down: a sale later pays less, so its minimum sits under now's 99%.
    expect(BigInt(sale.value.minOut)).toBeLessThan((BigInt(sale.value.dollarsOut) * 9_900n) / 10_000n);
    // YES, near 0.8, rises: a buy of it later gets fewer shares, so the same.
    const yes = await quoteTrade({ market: "m1", side: "yes", amount: TEN }, NOW);
    if (!yes.ok) throw new Error(yes.code);
    expect(BigInt(yes.value.minOut)).toBeLessThan((BigInt(yes.value.tokensOut) * 9_900n) / 10_000n);
    // NO falls, but the thinner pool moves further against a buy: later it gets fewer shares too, so the same.
    const no = await quoteTrade({ market: "m1", side: "no", amount: TEN }, NOW);
    if (!no.ok) throw new Error(no.code);
    expect(BigInt(no.value.minOut)).toBeLessThan((BigInt(no.value.tokensOut) * 9_900n) / 10_000n);
  });

  it("builds a sell recorded before its bytes leave: the wallet's own swap the other way, PNL paying the fee and no rent", async () => {
    holding(31n * DOLLAR);
    await pickedHere(visitor.publicKey);
    const answer = await sell();
    if (!answer.ok) throw new Error(answer.code);
    const transaction = decoded(answer.value.transaction);
    expect(transaction.message.staticAccountKeys[0]!.equals(fake.fund.publicKey)).toBe(true);
    expect(transaction.message.header.numRequiredSignatures).toBe(2);
    const quote = answer.value.quote;
    if (quote === null || quote.action !== "sell") throw new Error("not a sell quote");
    const row = await fake.client.predictTrade.findUniqueOrThrow({ where: { messageHash: messageHashOf(transaction.message.serialize()) } });
    expect(row).toMatchObject({
      kind: "sell", state: "built", wallet: visitor.publicKey.toBase58(), walletKind: "demo", side: "no", amountInMicro: 10n * DOLLAR, minOutMicro: BigInt(quote.minOut),
      refCode: null, signature: null, rentLamports: 0n, callerHash: "caller-a", networkHash: "network-a",
    });
    // The engine call is the wallet's NO-to-dollars swap of exactly these shares at exactly this minimum.
    const swap = transaction.message.compiledInstructions[swapIndex(transaction)]!;
    expect(swapOf(swap.data)).toEqual({ direction: "no_to_usdc", amountIn: 10n * DOLLAR, minOut: BigInt(quote.minOut) });
    // Every account the sale names is created (idempotently) at the wallet's cost, never the fund wallet's.
    const keys = transaction.message.staticAccountKeys;
    const payers = transaction.message.compiledInstructions
      .filter((instruction) => keys[instruction.programIdIndex]!.toBase58() === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL")
      .map((instruction) => keys[instruction.accountKeyIndexes[0]!]!.toBase58());
    expect(payers).toEqual([visitor.publicKey.toBase58(), visitor.publicKey.toBase58(), visitor.publicKey.toBase58()]);

    transaction.sign([visitor]);
    const signed = Buffer.from(transaction.serialize()).toString("base64");
    expect(checkSigned(signed, answer.value.tag).ok).toBe(true);
    // The tag covers the action, the side, the shares and the minimum: changing any of them in the signed bytes fails.
    for (const [offset, value] of [[8, 1], [8, 3], [9, 0xff], [17, 0]] as const) {
      const altered = decoded(signed);
      const data = altered.message.compiledInstructions[swapIndex(altered)]!.data;
      data[offset] = value === data[offset] ? value ^ 1 : value;
      expect(checkSigned(Buffer.from(altered.serialize()).toString("base64"), answer.value.tag)).toEqual({ ok: false, reason: "not_prepared_here" });
    }
  });

  it("refuses a wallet that never picked here through PNL, more shares than it holds, after the close, and a minimum off the price", async () => {
    holding(31n * DOLLAR);
    expect(await sell()).toEqual({ ok: false, code: "not_enough_shares" });
    // A buy straight through the engine (the sweep's) is no pick through PNL.
    await fake.client.predictTrade.create({ data: { marketId: "m1", kind: "buy", wallet: visitor.publicKey.toBase58(), walletKind: "direct", side: "no", state: "booked", source: "sweep", signature: "direct-sig" } });
    expect(await sell()).toEqual({ ok: false, code: "not_enough_shares" });
    await pickedHere(visitor.publicKey);
    holding(9n * DOLLAR);
    expect(await sell()).toEqual({ ok: false, code: "not_enough_shares" });
    fake.balances.delete(ata(noMint, visitor.publicKey));
    expect(await sell()).toEqual({ ok: false, code: "not_enough_shares" });
    holding(31n * DOLLAR);
    expect(await sell({ minOut: "999999999999" })).toEqual({ ok: false, code: "price_moved" });
    expect(await sell({ minOut: "1" })).toEqual({ ok: false, code: "price_moved" });
    expect(await sell({}, new Date(NOW.getTime() + 1_800_000))).toEqual({ ok: false, code: "market_not_open" });
    expect(await fake.client.predictTrade.count({ where: { kind: "sell" } })).toBe(0);
    // The shares it holds sell.
    expect((await sell({ amount: (31n * DOLLAR).toString() })).ok).toBe(true);
  });

  it("refuses a sell under one share unless it is all the wallet holds (dust would spend everyone's rations)", async () => {
    await pickedHere(visitor.publicKey);
    holding(31n * DOLLAR);
    expect(await sell({ amount: (MIN_SELL_SHARES_MICRO - 1n).toString() })).toEqual({ ok: false, code: "amount_too_small" });
    expect(await sell({ amount: "5" })).toEqual({ ok: false, code: "amount_too_small" });
    expect(await fake.client.predictTrade.count({ where: { kind: "sell" } })).toBe(0);
    expect((await sell({ amount: MIN_SELL_SHARES_MICRO.toString() })).ok).toBe(true);
    // Half a share is the whole holding: it sells.
    holding(MIN_SELL_SHARES_MICRO / 2n);
    expect((await sell({ amount: (MIN_SELL_SHARES_MICRO / 2n).toString() })).ok).toBe(true);
  });

  it("a wallet whose other accounts are gone pays their rent itself, or is refused; PNL never pays a sell's rent", async () => {
    await pickedHere(visitor.publicKey);
    fake.balances.set(ata(noMint, visitor.publicKey), 31n * DOLLAR);
    fake.balances.delete(ata(TEST_USDC_MINT, visitor.publicKey));
    expect(await sell()).toEqual({ ok: false, code: "sell_needs_sol" });
    fake.sol.set(visitor.publicKey.toBase58(), 10_000_000);
    const answer = await sell();
    if (!answer.ok) throw new Error(answer.code);
    expect((await fake.client.predictTrade.findFirstOrThrow({ where: { kind: "sell" } })).rentLamports).toBe(0n);
  });

  it("pauses with picks; the same message built twice is one row, never one carrying another wallet kind", async () => {
    holding(31n * DOLLAR);
    await pickedHere(visitor.publicKey);
    const first = await sell();
    const second = await sell();
    if (!first.ok || !second.ok) throw new Error("build refused");
    expect(second.value.transaction).toBe(first.value.transaction);
    expect(await fake.client.predictTrade.count({ where: { kind: "sell" } })).toBe(1);
    expect(await sell({ walletKind: "own" })).toEqual({ ok: false, code: "expired" });
    fake.claimsOnly = true;
    expect(await quoteTrade({ market: "m1", side: "no", amount: TEN, action: "sell" }, NOW)).toEqual({ ok: false, code: "picks_paused" });
    expect(await sell()).toEqual({ ok: false, code: "picks_paused" });
  });
});

/** A booked trade of the visitor's in m1, landed in `slot`. A sell's columns are signed: shares in as negative tokens. */
const bookedTrade = (input: { kind: "buy" | "sell"; side: "yes" | "no"; usdc: bigint; tokens: bigint; slot: number; signature?: string }) =>
  fake.client.predictTrade.create({
    data: {
      marketId: "m1", kind: input.kind, wallet: visitor.publicKey.toBase58(), walletKind: "demo", side: input.side, signature: input.signature ?? `${Keypair.generate().publicKey.toBase58()}x`,
      state: "booked", usdcInMicro: input.usdc, tokensOutMicro: input.tokens, slot: BigInt(input.slot), bookedAt: NOW,
    },
  });

describe("status", () => {
  it("a booked sell answers the side it sold, its shares left and its cost lowered in proportion; sold to zero, nothing", async () => {
    await bookedTrade({ kind: "buy", side: "no", usdc: 10n * DOLLAR, tokens: 31n * DOLLAR, slot: 100 });
    const signature = "7".repeat(88);
    await bookedTrade({ kind: "sell", side: "no", usdc: -2_700_000n, tokens: -15_500_000n, slot: 200, signature });
    fake.settled = { state: "booked", kind: "sell" };
    expect(await tradeStatus({ signature })).toEqual({
      ok: true,
      value: { state: "booked", kind: "sell", position: { market: "m1", slug: "a-vs-b", question: "Will A out-earn B?", side: "no", tokens: "15500000", cost: "5000000", status: "open", claimable: "0" } },
    });
    const last = "8".repeat(88);
    await bookedTrade({ kind: "sell", side: "no", usdc: -2_600_000n, tokens: -15_500_000n, slot: 300, signature: last });
    expect(await tradeStatus({ signature: last })).toEqual({ ok: true, value: { state: "booked", kind: "sell", position: null } });
    expect(fake.reads).toBe(0);
  });

  it("answers a landed trade as pending until it is booked, books it, and never claims a signature PNL never stored", async () => {
    expect(await tradeStatus({ signature: "5".repeat(88) })).toEqual({ ok: false, code: "not_prepared_here" });
    fake.settled = { state: "landed", kind: "buy" };
    fake.booked = { state: "landed", kind: "buy" };
    expect(await tradeStatus({ signature: "5".repeat(88) })).toEqual({ ok: true, value: { state: "pending", kind: "buy", position: null } });
    expect(fake.bookCalls).toBe(1);
    fake.settled = { state: "failed", kind: "buy" };
    expect(await tradeStatus({ signature: "5".repeat(88) })).toEqual({ ok: true, value: { state: "failed", kind: "buy", position: null } });
    expect(fake.bookCalls).toBe(1);
  });

  it("a booked buy answers with its position from the booked figures, without another node read", async () => {
    const signature = "6".repeat(88);
    await fake.client.predictTrade.create({
      data: { marketId: "m1", kind: "buy", wallet: visitor.publicKey.toBase58(), walletKind: "demo", side: "no", signature, state: "booked", usdcInMicro: 10n * DOLLAR, tokensOutMicro: 31n * DOLLAR },
    });
    fake.settled = { state: "booked", kind: "buy" };
    const answer = await tradeStatus({ signature });
    expect(answer).toEqual({
      ok: true,
      value: { state: "booked", kind: "buy", position: { market: "m1", slug: "a-vs-b", question: "Will A out-earn B?", side: "no", tokens: "31000000", cost: "10000000", status: "open", claimable: "0" } },
    });
    expect(fake.reads).toBe(0);
  });
});

describe("positions", () => {
  const booked = async (input: { side: "yes" | "no"; kind?: "buy" | "claim"; usdc?: bigint; tokens?: bigint; paid?: bigint; at?: Date }) =>
    fake.client.predictTrade.create({
      data: { marketId: "m1", kind: input.kind ?? "buy", wallet: visitor.publicKey.toBase58(), walletKind: "demo", side: input.side, signature: Keypair.generate().publicKey.toBase58() + "x", state: "booked", bookedAt: input.at ?? null, usdcInMicro: input.usdc ?? null, tokensOutMicro: input.tokens ?? null, claimPaidMicro: input.paid ?? null },
    });

  it("a trade booked since the last read is never answered from the 20 s cache (Sell must not offer half the old holding)", async () => {
    await booked({ side: "no", usdc: 10n * DOLLAR, tokens: 31n * DOLLAR, at: new Date(NOW.getTime() - 60_000) });
    fake.balances.set(ata(noMint, visitor.publicKey), 31n * DOLLAR);
    const tokens = async () => {
      const answer = await positionsOf({ wallet: visitor.publicKey.toBase58() });
      if (!answer.ok) throw new Error(answer.code);
      return answer.value.positions.map((one) => one.tokens);
    };
    expect(await tokens()).toEqual(["31000000"]);
    expect(fake.reads).toBe(1);
    // A second buy books: the next ask reads the chain again, inside the 20 s.
    await booked({ side: "no", usdc: 5n * DOLLAR, tokens: 14n * DOLLAR, at: NOW });
    fake.balances.set(ata(noMint, visitor.publicKey), 45n * DOLLAR);
    expect(await tokens()).toEqual(["45000000"]);
    expect(fake.reads).toBe(2);
    // Nothing new booked: the cached read answers.
    expect(await tokens()).toEqual(["45000000"]);
    expect(fake.reads).toBe(2);
  });

  it("reads the tokens held from the chain in one request and the cost from the booked trades", async () => {
    await booked({ side: "no", usdc: 10n * DOLLAR, tokens: 31n * DOLLAR });
    await booked({ side: "no", usdc: 5n * DOLLAR, tokens: 14n * DOLLAR });
    // The chain shows more than was booked (a trade straight through the engine): the chain's figure stands.
    fake.balances.set(ata(noMint, visitor.publicKey), 50n * DOLLAR);
    const answer = await positionsOf({ wallet: visitor.publicKey.toBase58() });
    expect(answer).toEqual({ ok: true, value: { positions: [{ market: "m1", slug: "a-vs-b", question: "Will A out-earn B?", side: "no", tokens: "50000000", cost: "15000000", status: "open", claimable: "0" }] } });
    expect(fake.reads).toBe(1);
    // Asked again within the 20 s: the same read, no second node call.
    await positionsOf({ wallet: visitor.publicKey.toBase58() });
    expect(fake.reads).toBe(1);
  });

  it("a sell takes its shares off and lowers the cost in proportion, in chain order; a side sold to zero is not listed", async () => {
    // Bought 40 NO for 10, sold 10 of them, bought 20 more for 5: 50 left at 7.5 + 5.
    await bookedTrade({ kind: "sell", side: "no", usdc: -2_000_000n, tokens: -10n * DOLLAR, slot: 200 });
    await bookedTrade({ kind: "buy", side: "no", usdc: 10n * DOLLAR, tokens: 40n * DOLLAR, slot: 100 });
    await bookedTrade({ kind: "buy", side: "no", usdc: 5n * DOLLAR, tokens: 20n * DOLLAR, slot: 300 });
    // YES: bought and sold out.
    await bookedTrade({ kind: "buy", side: "yes", usdc: 10n * DOLLAR, tokens: 12n * DOLLAR, slot: 110 });
    await bookedTrade({ kind: "sell", side: "yes", usdc: -9n * DOLLAR, tokens: -12n * DOLLAR, slot: 210 });
    fake.balances.set(ata(noMint, visitor.publicKey), 50n * DOLLAR);
    fake.balances.set(ata(yesMint, visitor.publicKey), 0n);
    const answer = await positionsOf({ wallet: visitor.publicKey.toBase58() });
    expect(answer).toEqual({ ok: true, value: { positions: [{ market: "m1", slug: "a-vs-b", question: "Will A out-earn B?", side: "no", tokens: "50000000", cost: "12500000", status: "open", claimable: "0" }] } });
    // Without a node, the booked shares stand the same way.
    forgetMarketReads();
    fake.nodeOk = false;
    const booked = await positionsOf({ wallet: visitor.publicKey.toBase58() });
    if (!booked.ok) throw new Error(booked.code);
    expect(booked.value.positions.map((one) => [one.side, one.tokens, one.cost])).toEqual([["no", "50000000", "12500000"]]);
  });

  it("without a node, the booked figures stand", async () => {
    await booked({ side: "yes", usdc: 10n * DOLLAR, tokens: 12n * DOLLAR });
    fake.nodeOk = false;
    const answer = await positionsOf({ wallet: visitor.publicKey.toBase58() });
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.value.positions).toEqual([expect.objectContaining({ side: "yes", tokens: "12000000", cost: "10000000", status: "open" })]);
  });

  it("after the result: the winner claimable, the loser lost; after the claim, claimed", async () => {
    await booked({ side: "yes", usdc: 10n * DOLLAR, tokens: 12n * DOLLAR });
    await booked({ side: "no", usdc: 10n * DOLLAR, tokens: 31n * DOLLAR });
    await fake.client.predictDecision.create({ data: { marketId: "m1", side: "no", evidenceVersion: 1, values: [], decidedBy: "test", resolvedAt: NOW } });
    fake.balances.set(ata(yesMint, visitor.publicKey), 12n * DOLLAR);
    fake.balances.set(ata(noMint, visitor.publicKey), 31n * DOLLAR);
    let answer = await positionsOf({ wallet: visitor.publicKey.toBase58() });
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.value.positions.map((one) => [one.side, one.status, one.claimable])).toEqual([["yes", "lost", "0"], ["no", "claimable", "31000000"]]);
    await booked({ side: "no", kind: "claim", paid: 31n * DOLLAR });
    fake.balances.delete(ata(yesMint, visitor.publicKey));
    fake.balances.delete(ata(noMint, visitor.publicKey));
    forgetMarketReads();
    answer = await positionsOf({ wallet: visitor.publicKey.toBase58() });
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.value.positions.map((one) => [one.side, one.status, one.tokens, one.received])).toEqual([["yes", "lost", "0", undefined], ["no", "claimed", "0", "31000000"]]);
  });

  it("a decision not yet resolved on chain keeps every position open; an address that is not a wallet is refused", async () => {
    await booked({ side: "no", usdc: 10n * DOLLAR, tokens: 31n * DOLLAR });
    await fake.client.predictDecision.create({ data: { marketId: "m1", side: "no", evidenceVersion: 1, values: [], decidedBy: "test" } });
    fake.balances.set(ata(noMint, visitor.publicKey), 31n * DOLLAR);
    const answer = await positionsOf({ wallet: visitor.publicKey.toBase58() });
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.value.positions[0]?.status).toBe("open");
    expect(await positionsOf({ wallet: "not-a-wallet" })).toEqual({ ok: false, code: "invalid_request" });
  });
});
