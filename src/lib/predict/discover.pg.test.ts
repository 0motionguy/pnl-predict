import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Keypair, PublicKey, TransactionInstruction, TransactionMessage, type VersionedTransactionResponse } from "@solana/web3.js";
import bs58 from "bs58";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "@/generated/prisma/client";

/**
 * DISCOVERY ON A REAL POSTGRES (PGlite) WITH A SCRIPTED DEVNET NODE. What it holds: a trade PNL's routes never saw
 * (sent by the wallet itself, or straight through the engine) becomes ONE landed trade to book; a trade PNL holds is
 * passed over; the market's own authority moving its seed is never a trade; a sell is recorded like a buy, a switch
 * between sides is logged, never booked; the cursor moves only past what was fully read, so a lagging node only delays;
 * the pass is bounded.
 */
vi.mock("server-only", () => ({}));

const fake = vi.hoisted(() => ({
  client: null as unknown as PrismaClient,
  /** Per market address: signatures newest first. */
  signatures: new Map<string, { signature: string; err: unknown }[]>(),
  transactions: new Map<string, unknown>(),
  /** Signatures no node holds yet. */
  missing: new Set<string>(),
  reads: [] as string[],
  logs: [] as { level: string; detail: Record<string, unknown> }[],
}));

vi.mock("@/lib/db", () => ({ db: () => fake.client }));
vi.mock("@/lib/observability/log", () => ({ log: (level: string, _scope: string, detail: Record<string, unknown>) => fake.logs.push({ level, detail }) }));
vi.mock("./wall", async (original) => {
  const actual = await original<typeof import("./wall")>();
  const connection = {
    getSignaturesForAddress: async (address: { toBase58(): string }, options: { until?: string; before?: string; limit: number }) => {
      const all = fake.signatures.get(address.toBase58()) ?? [];
      let from = options.before === undefined ? 0 : all.findIndex((one) => one.signature === options.before) + 1;
      const page: { signature: string; err: unknown }[] = [];
      for (; from < all.length && page.length < options.limit; from += 1) {
        if (all[from]!.signature === options.until) break;
        page.push(all[from]!);
      }
      return page;
    },
    getTransaction: async (signature: string) => {
      fake.reads.push(signature);
      return fake.missing.has(signature) ? null : (fake.transactions.get(signature) ?? null);
    },
  };
  return {
    ...actual,
    withDevnet: async <T,>(_purpose: string, call: (connection: never) => Promise<T>) => {
      try {
        return { ok: true, value: await call(connection as never) };
      } catch (error) {
        return { ok: false, reason: "node_unanswered", error };
      }
    },
  };
});

const { PREDICT_PROGRAM_ID } = await import("@/lib/predict/contract");
const { discoverTrades, engineActsOn } = await import("./discover");
const { messageHashOf } = await import("./relay");

const PROGRAM = new PublicKey(PREDICT_PROGRAM_ID);
const SWAP = [248, 198, 158, 145, 225, 117, 135, 200];
const CLAIM = [161, 215, 24, 59, 14, 236, 242, 221];
const REDEEM = [157, 102, 125, 192, 31, 48, 165, 114];
const NOW = new Date("2026-12-05T04:00:00.000Z");

let pg: PGlite;
let server: PGLiteSocketServer;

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
  await pg.exec(`DELETE FROM "PredictTrade"; DELETE FROM "PredictMarket";`);
  fake.signatures.clear();
  fake.transactions.clear();
  fake.missing.clear();
  fake.reads = [];
  fake.logs = [];
});

const u64 = (value: bigint) => {
  const out = Buffer.alloc(8);
  out.writeBigUInt64LE(value);
  return [...out];
};
/** One engine instruction: the wallet signs, the market is the second account (as the engine's swap and claim). */
const engineIx = (wallet: PublicKey, market: PublicKey, data: number[]) =>
  new TransactionInstruction({ programId: PROGRAM, keys: [{ pubkey: wallet, isSigner: true, isWritable: true }, { pubkey: market, isSigner: false, isWritable: true }], data: Buffer.from(data) });
const buy = (wallet: PublicKey, market: PublicKey, side: "yes" | "no", amount: bigint, minOut = 1n) => engineIx(wallet, market, [...SWAP, side === "yes" ? 0 : 1, ...u64(amount), ...u64(minOut)]);
const sell = (wallet: PublicKey, market: PublicKey) => engineIx(wallet, market, [...SWAP, 2, ...u64(5_000_000n), ...u64(1n)]);
/** YES straight into NO (yes_to_no): a switch between sides, never one trade PNL books. */
const switchSides = (wallet: PublicKey, market: PublicKey) => engineIx(wallet, market, [...SWAP, 4, ...u64(5_000_000n), ...u64(1n)]);
const claim = (wallet: PublicKey, market: PublicKey) => engineIx(wallet, market, [...CLAIM, ...u64(1n)]);
const redeem = (wallet: PublicKey, market: PublicKey) => engineIx(wallet, market, [...REDEEM, ...u64(3n)]);

let counter = 0;
/** A finalized transaction answer around these instructions, paid by `payer`; its signature is returned. */
function chainTx(payer: PublicKey, instructions: TransactionInstruction[], inner: TransactionInstruction[] = []): { signature: string; hash: string } {
  counter += 1;
  const message = new TransactionMessage({ payerKey: payer, recentBlockhash: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", instructions: [...instructions, ...inner] }).compileToV0Message();
  // Inner instructions: moved out of the top level into meta, as a program calling the engine would leave them.
  const top = message.compiledInstructions.slice(0, instructions.length);
  const called = message.compiledInstructions.slice(instructions.length);
  const asCalled = { ...message, compiledInstructions: top, serialize: () => message.serialize(), getAccountKeys: (args: unknown) => message.getAccountKeys(args as never) };
  const signature = bs58.encode(Buffer.from(`${String(counter).padStart(8, "0")}${"s".repeat(56)}`));
  const response = {
    slot: 1_000 + counter,
    blockTime: Math.floor(NOW.getTime() / 1000) - 60,
    transaction: { message: inner.length === 0 ? message : asCalled, signatures: [signature] },
    meta: { err: null, loadedAddresses: { writable: [], readonly: [] }, innerInstructions: called.length === 0 ? [] : [{ index: 0, instructions: called.map((ix) => ({ programIdIndex: ix.programIdIndex, accounts: ix.accountKeyIndexes, data: bs58.encode(ix.data) })) }], preTokenBalances: [], postTokenBalances: [] },
  } as unknown as VersionedTransactionResponse;
  fake.transactions.set(signature, response);
  return { signature, hash: messageHashOf(message.serialize()) };
}

async function listedMarket(slug = "alpha-vs-bravo", closesAt = NOW) {
  const authority = Keypair.generate().publicKey;
  const address = Keypair.generate().publicKey;
  const row = await fake.client.predictMarket.create({
    data: {
      slug, category: "trader_vs", template: "head_to_head", round: false, question: "Q?", yesLabel: "Yes", noLabel: "No", subjects: [], rules: {}, beneficiaries: [],
      opensAt: NOW, closesAt, measureFrom: NOW, observesAt: NOW, resolvesAfter: NOW, status: "open", engineMarketId: BigInt(Math.floor(Math.random() * 1e9) + 1),
      marketAddress: address.toBase58(), authority: authority.toBase58(), seedMicro: 200_000_000n, initialPriceBps: 5_000, createdBy: "t",
      createSignature: `create-${slug}`, yesMint: Keypair.generate().publicKey.toBase58(), noMint: Keypair.generate().publicKey.toBase58(),
    },
  });
  return { id: row.id, address, authority };
}
/** The market's signatures, oldest first as written here (the node answers newest first). */
const onChain = (address: PublicKey, oldestFirst: { signature: string; err?: unknown }[]) => fake.signatures.set(address.toBase58(), oldestFirst.map((one) => ({ signature: one.signature, err: one.err ?? null })).reverse());
const trades = () => fake.client.predictTrade.findMany({ orderBy: { createdAt: "asc" } });

describe("reading what a transaction did on a market", () => {
  it("a buy's side and amounts, a claim, a sell's side and amounts, a switch; nothing on another market; an engine call from another program", () => {
    const wallet = Keypair.generate().publicKey;
    const market = Keypair.generate().publicKey;
    const other = Keypair.generate().publicKey;
    const yes = chainTx(wallet, [buy(wallet, market, "yes", 25_000_000n, 46_000_000n)]);
    expect(engineActsOn(fake.transactions.get(yes.signature) as VersionedTransactionResponse, market.toBase58()).acts).toEqual([{ kind: "buy", side: "yes", wallet: wallet.toBase58(), amountIn: 25_000_000n, minOut: 46_000_000n }]);
    const no = chainTx(wallet, [buy(wallet, market, "no", 20_000_000n)]);
    expect(engineActsOn(fake.transactions.get(no.signature) as VersionedTransactionResponse, market.toBase58()).acts[0]).toMatchObject({ kind: "buy", side: "no", amountIn: 20_000_000n });
    const mixed = chainTx(wallet, [claim(wallet, market), sell(wallet, market), switchSides(wallet, market), redeem(wallet, market), buy(wallet, other, "yes", 1n)]);
    expect(engineActsOn(fake.transactions.get(mixed.signature) as VersionedTransactionResponse, market.toBase58()).acts).toEqual([
      { kind: "claim", wallet: wallet.toBase58() },
      { kind: "sell", side: "yes", wallet: wallet.toBase58(), amountIn: 5_000_000n, minOut: 1n },
      { kind: "other", what: "yes_to_no", wallet: wallet.toBase58(), feeBearing: true },
      { kind: "other", what: "engine_instruction", wallet: wallet.toBase58(), feeBearing: false },
    ]);
    const router = new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [], data: Buffer.from([1]) });
    const called = chainTx(wallet, [router], [buy(wallet, market, "yes", 7n)]);
    expect(engineActsOn(fake.transactions.get(called.signature) as VersionedTransactionResponse, market.toBase58()).acts).toEqual([{ kind: "buy", side: "yes", wallet: wallet.toBase58(), amountIn: 7n, minOut: 1n }]);
  });
});

describe("discovering trades PNL's routes never saw", () => {
  it("records one landed trade per direct buy, sell or claim; passes over PNL's own, the authority's seed moves, failures and liquidity; logs a switch; moves the cursor to the newest", async () => {
    const market = await listedMarket();
    const player = Keypair.generate().publicKey;
    const direct = Keypair.generate().publicKey;
    // The authority taking its seed back: a claim through the very same instruction, never a player's trade.
    const seed = chainTx(market.authority, [claim(market.authority, market.address)]);
    const twice = chainTx(direct, [buy(direct, market.address, "yes", 1_000_000n), buy(direct, market.address, "no", 1_000_000n)]);
    const routed = chainTx(player, [buy(player, market.address, "yes", 25_000_000n)]);
    await fake.client.predictTrade.create({ data: { marketId: market.id, kind: "buy", wallet: player.toBase58(), walletKind: "demo", side: "yes", signature: routed.signature, state: "booked" } });
    const directBuy = chainTx(direct, [buy(direct, market.address, "no", 12_000_000n, 20_000_000n)]);
    const failed = chainTx(direct, [buy(direct, market.address, "yes", 1n)]);
    const liquidity = chainTx(direct, [redeem(direct, market.address)]);
    const sold = chainTx(direct, [sell(direct, market.address)]);
    const switched = chainTx(direct, [switchSides(direct, market.address)]);
    const claimed = chainTx(direct, [claim(direct, market.address)]);
    onChain(market.address, [seed, routed, directBuy, { signature: failed.signature, err: { InstructionError: [0, "Custom"] } }, liquidity, sold, switched, twice, claimed]);

    expect(await discoverTrades(NOW)).toEqual({ markets: 1, found: 3, matched: 0 });
    expect((await trades()).filter((one) => one.source === "sweep").map((one) => [one.kind, one.side, one.wallet, one.walletKind, one.state, one.amountInMicro, one.minOutMicro, one.signature])).toEqual([
      ["buy", "no", direct.toBase58(), "direct", "landed", 12_000_000n, 20_000_000n, directBuy.signature],
      // A sell straight through the engine is one trade: landed, booked by the sweep like a buy (its shares in, its
      // fewest dollars out).
      ["sell", "yes", direct.toBase58(), "direct", "landed", 5_000_000n, 1n, sold.signature],
      // A switch between sides and a double buy carried a fee PNL cannot book as one trade: kept, never swept or counted.
      ["unbooked", null, direct.toBase58(), "direct", "unbooked", null, null, switched.signature],
      ["unbooked", null, direct.toBase58(), "direct", "unbooked", null, null, twice.signature],
      ["claim", null, direct.toBase58(), "direct", "landed", null, null, claimed.signature],
    ]);
    // PNL's own trade and the failed one were never read; the rest once each.
    expect(fake.reads).toEqual([seed.signature, directBuy.signature, liquidity.signature, sold.signature, switched.signature, twice.signature, claimed.signature]);
    expect(fake.logs.filter((one) => one.level === "error").map((one) => one.detail)).toEqual([
      { event: "trade_not_booked", market: market.id, signature: switched.signature, acts: ["yes_to_no"] },
      { event: "trade_not_booked", market: market.id, signature: twice.signature, acts: ["buy", "buy"] },
    ]);
    expect(await fake.client.predictMarket.findUnique({ where: { id: market.id }, select: { sweptSignature: true, sweptAt: true } })).toEqual({ sweptSignature: claimed.signature, sweptAt: NOW });

    // Again: nothing new on chain, nothing read, nothing written.
    fake.reads = [];
    expect(await discoverTrades(NOW)).toEqual({ markets: 1, found: 0, matched: 0 });
    expect([fake.reads, (await trades()).length]).toEqual([[], 6]);
  });

  it("a message PNL built takes its signature on its own row, keeping its referral code", async () => {
    const market = await listedMarket();
    const wallet = Keypair.generate().publicKey;
    const sent = chainTx(wallet, [buy(wallet, market.address, "yes", 5_000_000n)]);
    await fake.client.predictTrade.create({ data: { marketId: market.id, kind: "buy", wallet: wallet.toBase58(), walletKind: "own", side: "yes", messageHash: sent.hash, state: "built", refCode: "sharer1" } });
    onChain(market.address, [sent]);
    expect(await discoverTrades(NOW)).toEqual({ markets: 1, found: 0, matched: 1 });
    expect((await trades()).map((one) => [one.signature, one.state, one.walletKind, one.refCode, one.source])).toEqual([[sent.signature, "landed", "own", "sharer1", "relay"]]);
  });

  it("a node that does not hold a transaction yet stops the market there; the next pass resumes from it", async () => {
    const market = await listedMarket();
    const wallet = Keypair.generate().publicKey;
    const first = chainTx(wallet, [buy(wallet, market.address, "yes", 1_000_000n)]);
    const second = chainTx(wallet, [buy(wallet, market.address, "no", 2_000_000n)]);
    const third = chainTx(wallet, [buy(wallet, market.address, "yes", 3_000_000n)]);
    onChain(market.address, [first, second, third]);
    fake.missing.add(second.signature);
    await discoverTrades(NOW);
    expect((await trades()).map((one) => one.signature)).toEqual([first.signature]);
    expect((await fake.client.predictMarket.findUnique({ where: { id: market.id } }))!.sweptSignature).toBe(first.signature);
    fake.missing.clear();
    await discoverTrades(NOW);
    expect((await trades()).map((one) => one.signature)).toEqual([first.signature, second.signature, third.signature]);
  });

  it("reads at most ten transactions a pass, two markets, the one swept longest ago first", async () => {
    // Distinct closes: by close alone one and two would always come first and three never.
    const hour = 3_600_000;
    const one = await listedMarket("market-one", new Date(NOW.getTime() - 3 * hour));
    const two = await listedMarket("market-two", new Date(NOW.getTime() - 2 * hour));
    const three = await listedMarket("market-three", new Date(NOW.getTime() - hour));
    await fake.client.predictMarket.update({ where: { id: three.id }, data: { sweptAt: new Date(NOW.getTime() - 1) } });
    const wallet = Keypair.generate().publicKey;
    onChain(one.address, Array.from({ length: 12 }, (_unused, n) => chainTx(wallet, [buy(wallet, one.address, "yes", BigInt(n + 1))])));
    onChain(two.address, [chainTx(wallet, [buy(wallet, two.address, "no", 9n)])]);
    onChain(three.address, [chainTx(wallet, [buy(wallet, three.address, "no", 9n)])]);
    // One and two were never swept: they go first; one fills the whole budget.
    await discoverTrades(NOW);
    expect(fake.reads).toHaveLength(10);
    expect((await trades()).every((trade) => trade.marketId === one.id)).toBe(true);
    fake.reads = [];
    await discoverTrades(new Date(NOW.getTime() + 60_000));
    // Two (never swept) and three (swept longest ago) now; one waits for the next pass.
    expect(new Set((await trades()).map((trade) => trade.marketId))).toEqual(new Set([one.id, two.id, three.id]));
    expect((await trades()).filter((trade) => trade.marketId === one.id)).toHaveLength(10);
  });

  it("more than three pages of new signatures: walked down over passes, the oldest read first, nothing jumped, never stuck", async () => {
    const market = await listedMarket();
    const wallet = Keypair.generate().publicKey;
    const oldest = chainTx(wallet, [buy(wallet, market.address, "yes", 4_000_000n)]);
    const newest = chainTx(wallet, [buy(wallet, market.address, "no", 5_000_000n)]);
    // 3,500 failed transactions between them (anyone's cheap engine calls): listed, never read.
    const noise = Array.from({ length: 3_500 }, (_unused, n) => ({ signature: `noise${n}`, err: { InstructionError: [0, "Custom"] } }));
    onChain(market.address, [oldest, ...noise, newest]);
    const swept = () => fake.client.predictMarket.findUniqueOrThrow({ where: { id: market.id }, select: { sweptSignature: true, sweptBefore: true } });

    // Pass 1: three full pages and more below: only the anchor is stored; nothing read, the cursor unmoved.
    await discoverTrades(NOW);
    expect(fake.reads).toEqual([]);
    expect(fake.logs.some((one) => one.detail.event === "backlog")).toBe(true);
    expect(await swept()).toMatchObject({ sweptSignature: null, sweptBefore: expect.any(String) });
    // Pass 2: from the anchor down to the cursor: the oldest stretch is read, the oldest trade found first.
    await discoverTrades(new Date(NOW.getTime() + 60_000));
    expect((await trades()).map((one) => one.signature)).toEqual([oldest.signature]);
    expect((await swept()).sweptBefore).toBeNull();
    // Then from the top again, until everything is read; the newest trade comes last.
    for (let pass = 2; pass < 6 && (await trades()).length < 2; pass += 1) await discoverTrades(new Date(NOW.getTime() + pass * 60_000));
    expect((await trades()).map((one) => one.signature)).toEqual([oldest.signature, newest.signature]);
    expect(await swept()).toEqual({ sweptSignature: newest.signature, sweptBefore: null });
  });

  it("a signature PNL holds as failed while the chain finalized it goes back to landed for booking, and is said", async () => {
    const market = await listedMarket();
    const wallet = Keypair.generate().publicKey;
    const landed = chainTx(wallet, [buy(wallet, market.address, "yes", 1_000_000n)]);
    await fake.client.predictTrade.create({ data: { marketId: market.id, kind: "buy", wallet: wallet.toBase58(), walletKind: "demo", side: "yes", signature: landed.signature, state: "failed", errorDetail: "expired" } });
    onChain(market.address, [landed]);
    await discoverTrades(NOW);
    expect((await trades()).map((one) => [one.state, one.errorDetail, one.source])).toEqual([["landed", null, "relay"]]);
    expect(fake.logs.some((one) => one.level === "error" && one.detail.event === "failed_but_finalized" && one.detail.relanded === true)).toBe(true);
  });

  it("one transaction trading this market AND another: kept unbooked on this market, nothing booked on either", async () => {
    const one = await listedMarket("market-one");
    const two = await listedMarket("market-two");
    const wallet = Keypair.generate().publicKey;
    const both = chainTx(wallet, [buy(wallet, one.address, "yes", 3_000_000n), buy(wallet, two.address, "no", 3_000_000n)]);
    onChain(one.address, [both]);
    onChain(two.address, [both]);
    await discoverTrades(NOW);
    expect((await trades()).map((row) => [row.kind, row.state, row.signature, row.errorDetail])).toEqual([["unbooked", "unbooked", both.signature, "buy,other_market_x1"]]);
    expect(fake.logs.filter((log) => log.detail.event === "trade_not_booked")).toHaveLength(1);
  });

  it("a node that keeps no inner instructions proves nothing: the market stops there and nothing is written", async () => {
    const market = await listedMarket();
    const wallet = Keypair.generate().publicKey;
    const router = new TransactionInstruction({ programId: Keypair.generate().publicKey, keys: [], data: Buffer.from([1]) });
    const called = chainTx(wallet, [router], [buy(wallet, market.address, "yes", 7n)]);
    (fake.transactions.get(called.signature) as { meta: { innerInstructions: unknown } }).meta.innerInstructions = null;
    onChain(market.address, [called]);
    await discoverTrades(NOW);
    expect([(await trades()).length, (await fake.client.predictMarket.findUniqueOrThrow({ where: { id: market.id } })).sweptSignature]).toEqual([0, null]);
  });

  it("a market that closed more than two days ago leaves the rotation once nothing is left to list", async () => {
    const old = await listedMarket("long-closed", new Date(NOW.getTime() - 3 * 24 * 3_600_000));
    const wallet = Keypair.generate().publicKey;
    onChain(old.address, [chainTx(wallet, [buy(wallet, old.address, "yes", 1n)])]);
    expect(await discoverTrades(NOW)).toEqual({ markets: 0, found: 0, matched: 0 });
    await fake.client.predictMarket.update({ where: { id: old.id }, data: { sweptBefore: "an-anchor" } });
    expect((await discoverTrades(NOW)).markets).toBe(1);
  });
});
