import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { getAssociatedTokenAddressSync, TOKEN_PROGRAM_ID } from "@solana/spl-token";
import { Keypair, PublicKey, VersionedTransaction } from "@solana/web3.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "@/generated/prisma/client";
import { TEST_USDC_MINT } from "@/lib/predict/contract";

/**
 * TEST FUNDS ON A REAL POSTGRES (PGlite) WITH A SCRIPTED FAUCET AND NODES: the fund ration survives a new process
 * (PGlite) and the fund wallet is the only signer `fund` can reach.
 * The rations are rows, so a new process counts what an old one gave; the faucet goes first; the fund wallet signs one
 * fixed transfer, once, and a node that times out gets the same bytes again, never a second transfer.
 */

vi.mock("server-only", () => ({}));

const fake = vi.hoisted(() => ({
  client: null as unknown as PrismaClient,
  fund: null as unknown as import("@solana/web3.js").Keypair,
  human: true,
  faucet: { status: 200, body: { amount: 1000, sol: 0, signature: "" } as Record<string, unknown> },
  faucetCalls: 0,
  balances: new Map<string, bigint>(),
  down: new Set<string>(),
  /** Every broadcast, as `<node>:<base64>`. */
  sent: [] as string[],
  blockhashes: 0,
  /** The fund wallet's SOL, as `fundLamports` reads it (null: no node answered). */
  lamports: 5_000_000_000n as bigint | null,
  /** The Devnet wall's verdict for this process (null: it lets through). */
  wall: null as null | "no_node" | "not_devnet",
  /** What the human check was sent, and the site it answers it was solved on. */
  turnstile: [] as URLSearchParams[],
  hostname: "pnl.meme",
}));

vi.mock("@/lib/db", () => ({ db: () => fake.client }));
vi.mock("@/lib/observability/log", () => ({ log: () => undefined }));
vi.mock("./port/keys", () => ({ predictKey: (role: string) => (role === "fund" ? fake.fund : null), forgetPredictKeys: () => undefined }));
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
  const timeout = () => new Error("fetch failed: The operation was aborted due to timeout");
  const node = (name: string) => ({
    getAccountInfo: async (address: import("@solana/web3.js").PublicKey) => {
      if (fake.down.has(name)) throw timeout();
      const amount = fake.balances.get(address.toBase58());
      return amount === undefined ? null : tokenAccount(amount);
    },
    getLatestBlockhash: async () => {
      if (fake.down.has(name)) throw timeout();
      fake.blockhashes += 1;
      return { blockhash: web3.Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 9_000 };
    },
    sendRawTransaction: async (bytes: Uint8Array) => {
      if (fake.down.has(`${name}:send`)) throw timeout();
      fake.sent.push(`${name}:${Buffer.from(bytes).toString("base64")}`);
      return "ignored";
    },
  });
  const nodes = [node("primary"), node("backup")];
  return {
    ...actual,
    devnetNode: async () => (fake.wall === null ? { ok: true, connection: nodes[0], url: "https://devnet.test" } : { ok: false, reason: fake.wall }),
    withDevnet: async <T,>(_purpose: string, call: (connection: never) => Promise<T>) => {
      let error: unknown;
      for (const connection of nodes) {
        try {
          return { ok: true, value: await call(connection as never) };
        } catch (caught) {
          error = caught;
        }
      }
      return { ok: false, reason: "node_unanswered", error };
    },
  };
});

// The fund wallet's SOL pays every pick's fee: its floor is read through trade's cached reader, scripted here.
vi.mock("./trade", async (original) => ({ ...(await original<typeof import("./trade")>()), fundLamports: async () => fake.lamports }));

vi.stubEnv("TURNSTILE_SECRET_KEY", "turnstile-secret-for-tests");
vi.stubGlobal("fetch", async (url: string | URL, init?: RequestInit) => {
  const text = String(url);
  if (text.includes("challenges.cloudflare.com")) {
    fake.turnstile.push(new URLSearchParams(init?.body as URLSearchParams));
    return new Response(JSON.stringify({ success: fake.human, hostname: fake.hostname }), { status: 200 });
  }
  if (text.includes("pm-amm-devnet")) {
    fake.faucetCalls += 1;
    if (fake.faucet.status === 0) throw new Error("fetch failed: The operation was aborted due to timeout");
    return new Response(JSON.stringify(fake.faucet.body), { status: fake.faucet.status });
  }
  throw new Error(`unexpected fetch ${text}`);
});

const { ENOUGH_MICRO, FUND_RATIONS, fundWallet, TOP_UP_FLOOR_LAMPORTS, TOP_UP_MICRO } = await import("./fund");
const { FUND_PICK_FLOOR_LAMPORTS } = await import("./trade");

const DOLLAR = 1_000_000n;
const NOW = new Date("2026-12-05T15:00:00Z");
const FAUCET_SIGNATURE = "5EnXrnNZUsaeyLwBmqYvgXSaCemaBs4FytAyDxTZRAudpLWYfdjTe1jJazPGXuhg4N8qHCPiGzKkf4xVwGGgYESV";
let pg: PGlite;
let server: PGLiteSocketServer;

const usdcAccount = (owner: PublicKey) => getAssociatedTokenAddressSync(new PublicKey(TEST_USDC_MINT), owner, true);
const VISITOR_IP = "203.0.113.9";
/** One caller sits in its own network unless a test names one. */
const ask = (wallet: PublicKey, callerHash = "caller-1", at = NOW, networkHash = `network-of-${callerHash}`) =>
  fundWallet({ wallet: wallet.toBase58(), walletKind: "demo", turnstile: "token" }, { callerHash, networkHash, ip: VISITOR_IP }, at);
const rows = () => fake.client.predictFunding.findMany({ orderBy: { createdAt: "asc" }, select: { wallet: true, source: true, state: true, amountMicro: true, signature: true } });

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
  await pg.exec(`DELETE FROM "PredictFunding"`);
  fake.fund = Keypair.generate();
  fake.human = true;
  fake.faucet = { status: 200, body: { amount: 1000, sol: 0, signature: FAUCET_SIGNATURE } };
  fake.faucetCalls = 0;
  fake.balances = new Map([[usdcAccount(fake.fund.publicKey).toBase58(), 10_000n * DOLLAR]]);
  fake.down = new Set();
  fake.sent = [];
  fake.blockhashes = 0;
  fake.lamports = 5_000_000_000n;
  fake.wall = null;
  fake.turnstile = [];
  fake.hostname = "pnl.meme";
});

describe("the faucet first", () => {
  it("a wallet that passed the human check gets the faucet's 1,000 test dollars, recorded once", async () => {
    const wallet = Keypair.generate().publicKey;
    expect(await ask(wallet)).toEqual({ ok: true, value: { state: "sent", source: "faucet", amount: (1_000n * DOLLAR).toString(), signature: FAUCET_SIGNATURE } });
    expect(await rows()).toEqual([{ wallet: wallet.toBase58(), source: "faucet", state: "sent", amountMicro: 1_000n * DOLLAR, signature: FAUCET_SIGNATURE }]);
    expect(fake.sent).toEqual([]);
  });

  it("a failed human check gives nothing and records nothing", async () => {
    fake.human = false;
    expect(await ask(Keypair.generate().publicKey)).toEqual({ ok: false, code: "human_check_failed" });
    expect(await rows()).toEqual([]);
    expect(fake.faucetCalls).toBe(0);
  });

  it("a wallet holding enough for the largest pick is already funded; the faucet is never asked", async () => {
    const wallet = Keypair.generate().publicKey;
    fake.balances.set(usdcAccount(wallet).toBase58(), ENOUGH_MICRO);
    expect(await ask(wallet)).toEqual({ ok: true, value: { state: "already_funded", source: null, amount: "0", signature: null } });
    expect(fake.faucetCalls).toBe(0);
  });

  it("the fund wallet itself, or an address that is not a wallet, is refused", async () => {
    expect(await ask(fake.fund.publicKey)).toEqual({ ok: false, code: "invalid_request" });
    expect(await fundWallet({ wallet: "not-a-wallet", walletKind: "own", turnstile: "t" }, { callerHash: "c", networkHash: "n", ip: null }, NOW)).toEqual({ ok: false, code: "invalid_request" });
  });
});

describe("what the faucet's silence and the human check cannot do", () => {
  it("a faucet that does not answer (a 5xx, a timeout) is no refusal: PNL pays nothing, the wallet is held ten minutes, then the next ask reads its balance first", async () => {
    const wallet = Keypair.generate().publicKey;
    const later = (minutes: number) => new Date(NOW.getTime() + minutes * 60_000);
    fake.faucet = { status: 503, body: { error: "upstream" } };
    expect(await ask(wallet)).toEqual({ ok: false, code: "unanswered" });
    // An immediate retry while the faucet's own transfer may still be on its way: held, and never PNL's top-up on top
    // of it even if the faucet now says no.
    fake.faucet = { status: 429, body: { error: "This wallet already used the faucet" } };
    expect(await ask(wallet, "caller-1", later(1))).toEqual({ ok: false, code: "rate_limited" });
    expect(fake.sent).toEqual([]);
    fake.faucet = { status: 0, body: {} };
    expect(await ask(wallet, "caller-1", later(11))).toEqual({ ok: false, code: "unanswered" });
    expect(fake.sent).toEqual([]);
    expect((await rows()).map((row) => [row.source, row.state])).toEqual([["none", "unanswered"], ["none", "refused"], ["none", "unanswered"]]);
    // The faucet's late transfer landed: the next ask after the hold (those rows count for nothing else) reads it first.
    fake.balances.set(usdcAccount(wallet).toBase58(), ENOUGH_MICRO);
    expect(await ask(wallet, "caller-1", later(22))).toEqual({ ok: true, value: { state: "already_funded", source: null, amount: "0", signature: null } });
    expect(fake.faucetCalls).toBe(2);
  });

  it("a faucet answer that is not one (a 200 without a signature) is silence too, never a PNL top-up", async () => {
    fake.faucet = { status: 200, body: { amount: 1000 } };
    expect(await ask(Keypair.generate().publicKey)).toEqual({ ok: false, code: "unanswered" });
    expect(fake.sent).toEqual([]);
  });

  it("the human check is sent the visitor's address", async () => {
    expect((await ask(Keypair.generate().publicKey)).ok).toBe(true);
    expect(fake.turnstile).toHaveLength(1);
    expect(fake.turnstile[0]!.get("remoteip")).toBe(VISITOR_IP);
    expect(fake.turnstile[0]!.get("response")).toBe("token");
  });

  it("in production a check solved on another site is refused; one solved on pnl.meme passes", async () => {
    const before = process.env.NODE_ENV;
    vi.stubEnv("NODE_ENV", "production");
    try {
      fake.hostname = "evil.example";
      expect(await ask(Keypair.generate().publicKey, "c-1")).toEqual({ ok: false, code: "human_check_failed" });
      fake.hostname = "pnl.meme.evil.example";
      expect(await ask(Keypair.generate().publicKey, "c-2")).toEqual({ ok: false, code: "human_check_failed" });
      fake.hostname = "pnl.meme";
      expect((await ask(Keypair.generate().publicKey, "c-3")).ok).toBe(true);
      expect(fake.faucetCalls).toBe(1);
      // Production without the check's secret refuses; it never waves a visitor through.
      vi.stubEnv("TURNSTILE_SECRET_KEY", "");
      expect(await ask(Keypair.generate().publicKey, "c-4")).toEqual({ ok: false, code: "human_check_failed" });
      expect(fake.faucetCalls).toBe(1);
    } finally {
      vi.stubEnv("NODE_ENV", before ?? "test");
      vi.stubEnv("TURNSTILE_SECRET_KEY", "turnstile-secret-for-tests");
    }
  });

  it("a process the Devnet wall refuses spends no human check and writes no row", async () => {
    fake.wall = "no_node";
    expect(await ask(Keypair.generate().publicKey)).toEqual({ ok: false, code: "refused_by_network" });
    fake.wall = "not_devnet";
    expect(await ask(Keypair.generate().publicKey)).toEqual({ ok: false, code: "not_devnet" });
    expect(fake.turnstile).toEqual([]);
    expect(await rows()).toEqual([]);
  });
});

describe("PNL's top-up when the faucet says no", () => {
  beforeEach(() => {
    fake.faucet = { status: 429, body: { error: "This wallet already used the faucet" } };
  });

  it("signs ONE fixed transfer: the wallet's test-dollar account if missing, then 100 test dollars of the test mint", async () => {
    const wallet = Keypair.generate().publicKey;
    const answer = await ask(wallet);
    if (!answer.ok) throw new Error(answer.code);
    expect(answer.value).toMatchObject({ state: "sent", source: "pnl", amount: TOP_UP_MICRO.toString() });
    expect(fake.sent).toHaveLength(1);
    const transaction = VersionedTransaction.deserialize(Buffer.from(fake.sent[0]!.split(":")[1]!, "base64"));
    const keys = transaction.message.staticAccountKeys;
    expect(keys[0]!.equals(fake.fund.publicKey)).toBe(true);
    expect(transaction.message.header.numRequiredSignatures).toBe(1);
    const programs = transaction.message.compiledInstructions.map((ix) => keys[ix.programIdIndex]!.toBase58());
    expect(programs).toEqual(["ComputeBudget111111111111111111111111111111", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", TOKEN_PROGRAM_ID.toBase58()]);
    const transfer = transaction.message.compiledInstructions[2]!;
    // TransferChecked: [12, amount u64 LE, decimals]; accounts source, mint, destination, owner.
    expect(transfer.data[0]).toBe(12);
    expect(Buffer.from(transfer.data).readBigUInt64LE(1)).toBe(TOP_UP_MICRO);
    expect(transfer.accountKeyIndexes.map((index) => keys[index]!.toBase58())).toEqual([
      usdcAccount(fake.fund.publicKey).toBase58(), TEST_USDC_MINT, usdcAccount(wallet).toBase58(), fake.fund.publicKey.toBase58(),
    ]);
    const [row] = await rows();
    expect(row).toMatchObject({ source: "pnl", state: "sent", amountMicro: TOP_UP_MICRO, signature: answer.value.signature });
  });

  it("a node that times out on the send gets the SAME bytes on the next node, never a second transfer", async () => {
    fake.down.add("primary:send");
    const answer = await ask(Keypair.generate().publicKey);
    if (!answer.ok) throw new Error(answer.code);
    expect(fake.sent.map((line) => line.split(":")[0])).toEqual(["backup"]);
    expect(fake.blockhashes).toBe(1);
    fake.down.add("backup:send");
    const second = await ask(Keypair.generate().publicKey);
    // No node took it: the row keeps its one signature as `sending`, and nothing was re-signed.
    expect(second).toEqual({ ok: false, code: "unanswered" });
    expect(fake.blockhashes).toBe(2);
    const last = (await rows()).at(-1)!;
    expect(last).toMatchObject({ state: "sending", source: "pnl" });
    expect(last.signature).not.toBeNull();
  });

  it("a fund float below one top-up is closed, never a half-built transfer", async () => {
    fake.balances.set(usdcAccount(fake.fund.publicKey).toBase58(), TOP_UP_MICRO - 1n);
    expect(await ask(Keypair.generate().publicKey)).toEqual({ ok: false, code: "funding_closed" });
    expect(fake.sent).toEqual([]);
  });

  it("the fund wallet's SOL below the top-up floor (well above the pick floor) closes top-ups; an unread balance refuses", async () => {
    expect(TOP_UP_FLOOR_LAMPORTS).toBeGreaterThan(FUND_PICK_FLOOR_LAMPORTS);
    fake.lamports = TOP_UP_FLOOR_LAMPORTS - 1n;
    expect(await ask(Keypair.generate().publicKey, "c-1")).toEqual({ ok: false, code: "funding_closed" });
    fake.lamports = null;
    expect(await ask(Keypair.generate().publicKey, "c-2")).toEqual({ ok: false, code: "refused_by_network" });
    expect(fake.sent).toEqual([]);
    expect((await rows()).every((row) => row.state === "refused")).toBe(true);
    fake.lamports = TOP_UP_FLOOR_LAMPORTS;
    expect((await ask(Keypair.generate().publicKey, "c-3")).ok).toBe(true);
  });

  it(`at most ${FUND_RATIONS.topUpsPerDay} top-ups a day, counted with the hours before this one`, async () => {
    const earlier = new Date(NOW.getTime() - 5 * 60 * 60_000);
    await fake.client.predictFunding.createMany({
      data: Array.from({ length: FUND_RATIONS.topUpsPerDay }, (_, index) => ({
        wallet: Keypair.generate().publicKey.toBase58(), walletKind: "demo", callerHash: `day-${index}`, networkHash: `net-${index}`,
        source: "pnl", amountMicro: TOP_UP_MICRO, state: "sent", createdAt: earlier,
      })),
    });
    expect(await ask(Keypair.generate().publicKey, "fresh")).toEqual({ ok: false, code: "funding_closed" });
    expect(fake.sent).toEqual([]);
  });

  it(`at most ${FUND_RATIONS.topUpsPerHour} top-ups an hour even when everybody asks at once`, async () => {
    const answers = await Promise.all(Array.from({ length: FUND_RATIONS.topUpsPerHour + 5 }, (_, index) => ask(Keypair.generate().publicKey, `rush-${index}`)));
    const passed = answers.filter((answer) => answer.ok).length;
    expect(passed).toBeLessThanOrEqual(FUND_RATIONS.topUpsPerHour);
    expect(fake.sent).toHaveLength(passed);
    expect(answers.filter((answer) => !answer.ok).every((answer) => !answer.ok && answer.code === "funding_closed")).toBe(true);
  });

  it(`at most ${FUND_RATIONS.topUpsPerHour} top-ups an hour over everybody`, async () => {
    for (let index = 0; index < FUND_RATIONS.topUpsPerHour; index += 1) {
      expect((await ask(Keypair.generate().publicKey, `caller-${index}`)).ok).toBe(true);
    }
    expect(await ask(Keypair.generate().publicKey, "caller-new")).toEqual({ ok: false, code: "funding_closed" });
    expect(fake.sent).toHaveLength(FUND_RATIONS.topUpsPerHour);
  });
});

describe("rations that are rows, so a new process counts what an old one gave", () => {
  it("one funding per wallet an hour; the next hour it may ask again", async () => {
    const wallet = Keypair.generate().publicKey;
    expect((await ask(wallet)).ok).toBe(true);
    expect(await ask(wallet, "caller-2", new Date(NOW.getTime() + 60_000))).toEqual({ ok: false, code: "rate_limited" });
    expect((await ask(wallet, "caller-2", new Date(NOW.getTime() + 61 * 60_000))).ok).toBe(true);
  });

  it(`at most ${FUND_RATIONS.perCallerDay} fundings per caller a day, whatever the wallets`, async () => {
    for (let index = 0; index < FUND_RATIONS.perCallerDay; index += 1) expect((await ask(Keypair.generate().publicKey, "one-caller")).ok).toBe(true);
    expect(await ask(Keypair.generate().publicKey, "one-caller")).toEqual({ ok: false, code: "rate_limited" });
    expect((await ask(Keypair.generate().publicKey, "one-caller", new Date(NOW.getTime() + 25 * 60 * 60_000))).ok).toBe(true);
  });

  it(`at most ${FUND_RATIONS.perNetworkDay} fundings per network a day, whatever the callers inside it`, async () => {
    for (let index = 0; index < FUND_RATIONS.perNetworkDay; index += 1) {
      expect((await ask(Keypair.generate().publicKey, `neighbour-${index}`, NOW, "one-network")).ok).toBe(true);
    }
    expect(await ask(Keypair.generate().publicKey, "neighbour-new", NOW, "one-network")).toEqual({ ok: false, code: "rate_limited" });
    expect((await ask(Keypair.generate().publicKey, "neighbour-new", NOW, "other-network")).ok).toBe(true);
  });

  it(`closes for everybody past ${FUND_RATIONS.walletsPerHour} fundings an hour`, async () => {
    await fake.client.predictFunding.createMany({
      data: Array.from({ length: FUND_RATIONS.walletsPerHour }, (_, index) => ({ wallet: `w${index}`, walletKind: "demo", callerHash: `c${index}`, source: "faucet", amountMicro: 1n, state: "sent", createdAt: new Date(NOW.getTime() - 60_000) })),
    });
    expect(await ask(Keypair.generate().publicKey, "fresh")).toEqual({ ok: false, code: "funding_closed" });
    expect(fake.faucetCalls).toBe(0);
  });

  it("two requests racing for one wallet's slot never both pass", async () => {
    const wallet = Keypair.generate().publicKey;
    const answers = await Promise.all([ask(wallet, "a"), ask(wallet, "b")]);
    expect(answers.filter((answer) => answer.ok).length).toBeLessThanOrEqual(1);
    expect(fake.faucetCalls).toBeLessThanOrEqual(1);
  });
});
