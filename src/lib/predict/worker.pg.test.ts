import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { Keypair } from "@solana/web3.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "@/generated/prisma/client";

/**
 * PREDICT'S LOOP ON A REAL POSTGRES (PGlite) WITH THE CHAIN, THE LEASE AND THE SWITCH SCRIPTED. Three locks hold it:
 * the host's PNL_PREDICT_ENABLED, the word `worker`, one leader
 * at a time. Each pass is bounded and a failed pass never stops the next.
 */

vi.mock("server-only", () => ({}));

const fake = vi.hoisted(() => ({
  client: null as unknown as PrismaClient,
  wordOn: true,
  leader: true as boolean,
  leaseAsks: [] as string[],
  armed: false,
  /** YES price the chain shows for every market; null = the market account cannot be read. */
  yes: 0.62 as number | null,
  nodeOk: true,
  height: 100,
  settled: [] as string[],
  booked: [] as string[],
  settleTo: "landed" as "pending" | "landed" | "failed",
  resent: [] as string[],
  failPrices: false,
  /** The switch's word `create` (opening markets), apart from `worker`. */
  createOn: true,
  /** Signatures whose settle read throws, and landed trades whose booking is held (they stay landed). */
  throwFor: new Set<string>(),
  heldBooking: new Set<string>(),
  /** Run on every market read (a slow node, for the tick budget). */
  onRead: null as null | (() => void),
  readingPasses: 0,
  resolveOn: true,
}));

vi.mock("@/lib/db", () => ({ db: () => fake.client }));
vi.mock("@/lib/observability/log", () => ({ log: () => undefined }));
vi.mock("@/lib/network/lease", () => ({
  acquireLease: async (owner: string) => {
    fake.leaseAsks.push(owner);
    return fake.leader;
  },
}));
vi.mock("./port/switches", () => ({
  predictPartOn: async (word: string) => (word === "worker" ? fake.wordOn : word === "create" ? fake.wordOn && fake.createOn : word === "resolve" ? fake.wordOn && fake.resolveOn : false),
}));
vi.mock("./port/env", () => ({ predictEnv: () => ({ enabled: fake.armed }) }));
vi.mock("./engine", () => ({
  readMarket: async () => {
    fake.onRead?.();
    if (fake.failPrices) throw new Error("engine read exploded");
    return fake.yes === null ? null : { yes: fake.yes };
  },
  marketState: (market: { yes: number }) => ({ yes: market.yes }),
}));
vi.mock("./wall", () => ({
  withDevnet: async <T,>(_purpose: string, call: (connection: never) => Promise<T>) => {
    if (!fake.nodeOk) return { ok: false, reason: "node_unanswered" };
    try {
      return { ok: true, value: await call({ getBlockHeight: async () => fake.height } as never) };
    } catch (error) {
      if (fake.failPrices) throw error;
      return { ok: false, reason: "node_unanswered", error };
    }
  },
}));
vi.mock("./send", () => ({
  settlePending: async (signature: string) => {
    if (fake.throwFor.has(signature)) throw new Error("settle read exploded");
    fake.settled.push(signature);
    return { state: fake.settleTo, kind: "buy" };
  },
}));
vi.mock("./book", () => ({
  bookLanded: async (signature: string) => {
    fake.booked.push(signature);
    return { state: fake.heldBooking.has(signature) ? "landed" : "booked", kind: "buy" };
  },
}));
vi.mock("./result", () => ({
  takeDueReadings: async () => {
    fake.readingPasses += 1;
    return 0;
  },
}));
vi.mock("./operator", () => ({
  sendStoredCreate: async (bytes: Uint8Array) => {
    fake.resent.push(Buffer.from(bytes).toString("utf8"));
    return { ok: true, already: false };
  },
}));

const { moveStates, resendCreates, resendResolves, runPredictLoop, startPredictLoop, stopPredictLoop, storePrices, sweepTrades } = await import("./worker");

const NOW = new Date("2026-12-05T15:00:30Z");
let pg: PGlite;
let server: PGLiteSocketServer;
let nextMarket = 1;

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
  stopPredictLoop();
  await fake.client.$disconnect();
  await server.stop();
  await pg.close();
});

beforeEach(async () => {
  await pg.exec(`DELETE FROM "PredictTrade"; DELETE FROM "PredictPrice"; DELETE FROM "PredictMarket"; DELETE FROM "PredictDecision"`);
  Object.assign(fake, { wordOn: true, leader: true, leaseAsks: [], armed: false, yes: 0.62, nodeOk: true, height: 100, settled: [], booked: [], settleTo: "landed", resent: [], failPrices: false, createOn: true, throwFor: new Set(), heldBooking: new Set(), onRead: null, readingPasses: 0, resolveOn: true });
});

type MarketOver = { status?: string; closesAt?: Date; yesMint?: string | null; priceReadAt?: Date | null; createSignature?: string | null; createTransactionBase64?: string | null; createLastValidBlockHeight?: bigint | null };
async function market(over: MarketOver = {}): Promise<string> {
  const n = nextMarket++;
  const row = await fake.client.predictMarket.create({
    data: {
      slug: `m-${n}`, category: "trader_vs", template: "head_to_head", question: "q", yesLabel: "Yes", noLabel: "No", subjects: [], rules: {}, beneficiaries: [],
      opensAt: new Date(NOW.getTime() - 3_600_000), closesAt: over.closesAt ?? new Date(NOW.getTime() + 3_600_000), measureFrom: NOW, observesAt: NOW, resolvesAfter: NOW,
      status: over.status ?? "open", engineMarketId: BigInt(n), marketAddress: Keypair.generate().publicKey.toBase58(), authority: "auth", seedMicro: 200_000_000n, initialPriceBps: 5_000,
      yesMint: over.yesMint === undefined ? Keypair.generate().publicKey.toBase58() : over.yesMint, priceReadAt: over.priceReadAt ?? null,
      createSignature: over.createSignature ?? null, createTransactionBase64: over.createTransactionBase64 ?? null, createLastValidBlockHeight: over.createLastValidBlockHeight ?? null, createdBy: "op",
    },
  });
  return row.id;
}
const trade = (signature: string | null, state: string, sentAt: Date | null) =>
  fake.client.predictTrade.create({ data: { marketId: "m", kind: "buy", wallet: Keypair.generate().publicKey.toBase58(), walletKind: "demo", state, signature, sentAt } });

describe("the passes", () => {
  it("states: a listed market whose picks closed moves to closed; an open one and a draft stay", async () => {
    const closed = await market({ closesAt: new Date(NOW.getTime() - 1_000) });
    const open = await market();
    const draft = await market({ status: "draft", closesAt: new Date(NOW.getTime() - 1_000) });
    expect(await moveStates(NOW)).toBe(1);
    const status = async (id: string) => (await fake.client.predictMarket.findUniqueOrThrow({ where: { id } })).status;
    expect([await status(closed), await status(open), await status(draft)]).toEqual(["closed", "open", "draft"]);
  });

  it("prices: one row a minute per open market (a second tick in the same minute adds none), on the row the reads serve", async () => {
    const id = await market();
    expect(await storePrices(NOW)).toBe(1);
    fake.yes = 0.7;
    expect(await storePrices(new Date(NOW.getTime() + 10_000))).toBe(1);
    const prices = await fake.client.predictPrice.findMany({ where: { marketId: id } });
    expect(prices).toEqual([{ marketId: id, at: new Date("2026-12-05T15:00:00Z"), yes: 0.62 }]);
    expect(await fake.client.predictMarket.findUniqueOrThrow({ where: { id }, select: { priceYes: true } })).toEqual({ priceYes: 0.7 });
  });

  it("prices: at most eight markets a tick, those read longest ago first; nothing for a closed, mintless or unreadable market", async () => {
    const stale = await market({ priceReadAt: new Date(NOW.getTime() - 3_600_000) });
    for (let n = 0; n < 9; n += 1) await market({ priceReadAt: new Date(NOW.getTime() - 60_000) });
    await market({ closesAt: new Date(NOW.getTime() - 1_000) });
    await market({ yesMint: null });
    expect(await storePrices(NOW)).toBe(8);
    expect(await fake.client.predictPrice.count({ where: { marketId: stale } })).toBe(1);
    await pg.exec(`DELETE FROM "PredictPrice"`);
    fake.yes = null;
    expect(await storePrices(NOW)).toBe(0);
    fake.yes = 1.5;
    expect(await storePrices(NOW)).toBe(0);
    expect(await fake.client.predictPrice.count()).toBe(0);
  });

  it("sweep: settles a pending trade older than 20 s and books what landed; a fresh send is the ticket's to watch", async () => {
    await trade("old-pending", "pending", new Date(NOW.getTime() - 21_000));
    await trade("fresh-pending", "pending", new Date(NOW.getTime() - 5_000));
    await trade("landed-one", "landed", new Date(NOW.getTime() - 60_000));
    await trade(null, "built", null);
    expect(await sweepTrades(NOW)).toEqual({ settled: 1, booked: 2 });
    expect(fake.settled).toEqual(["old-pending"]);
    expect(fake.booked.sort()).toEqual(["landed-one", "old-pending"]);
  });

  it("sweep: a trade the chain still calls pending is not booked; at most 25 a tick", async () => {
    fake.settleTo = "pending";
    for (let n = 0; n < 30; n += 1) await trade(`p-${n}`, "pending", new Date(NOW.getTime() - 60_000 - n));
    expect(await sweepTrades(NOW)).toEqual({ settled: 0, booked: 0 });
    expect(fake.settled).toHaveLength(25);
    expect(fake.booked).toEqual([]);
  });

  it("sweep: the trade looked at longest ago goes first, so ones it cannot settle or book yet never hold the front", async () => {
    fake.settleTo = "pending";
    for (let n = 0; n < 30; n += 1) await trade(`p-${n}`, "pending", new Date(NOW.getTime() - 60_000 - n));
    await sweepTrades(NOW);
    // The oldest sends first: p-29 down to p-5; each stamped.
    expect(fake.settled).toEqual(Array.from({ length: 25 }, (_, i) => `p-${29 - i}`));
    expect(await fake.client.predictTrade.count({ where: { checkedAt: NOW } })).toBe(25);
    fake.settled = [];
    const next = new Date(NOW.getTime() + 60_000);
    await sweepTrades(next);
    // The five never looked at come first, then the ones looked at longest ago.
    expect(fake.settled.slice(0, 5)).toEqual(["p-4", "p-3", "p-2", "p-1", "p-0"]);
    expect(fake.settled).toHaveLength(25);
    expect(await fake.client.predictTrade.count({ where: { checkedAt: null } })).toBe(0);
  });

  it("sweep: a landed trade whose booking is held stays at the back; one that throws is said and the sweep goes on", async () => {
    for (let n = 0; n < 25; n += 1) await trade(`held-${n}`, "landed", new Date(NOW.getTime() - 120_000 - n));
    for (let n = 0; n < 25; n += 1) fake.heldBooking.add(`held-${n}`);
    await sweepTrades(NOW);
    await trade("boom", "pending", new Date(NOW.getTime() - 60_000));
    await trade("fresh-landed", "landed", new Date(NOW.getTime() - 60_000));
    fake.throwFor.add("boom");
    fake.booked = [];
    expect(await sweepTrades(new Date(NOW.getTime() + 60_000))).toEqual({ settled: 0, booked: 1 });
    // The two never looked at went first, ahead of the 25 held ones; the throwing one did not stop the other.
    expect(fake.booked[0]).toBe("fresh-landed");
    expect(await fake.client.predictTrade.findFirstOrThrow({ where: { signature: "boom" } })).toMatchObject({ state: "pending", checkedAt: new Date(NOW.getTime() + 60_000) });
  });

  it("creates: a stored create whose blockhash may live is sent again as the same bytes; one past its height is not", async () => {
    await market({ status: "draft", createSignature: "sig-live", createTransactionBase64: Buffer.from("live-bytes").toString("base64"), createLastValidBlockHeight: 150n });
    await market({ status: "draft", createSignature: "sig-dead", createTransactionBase64: Buffer.from("dead-bytes").toString("base64"), createLastValidBlockHeight: 90n });
    await market({ status: "draft" });
    expect(await resendCreates()).toBe(1);
    expect(fake.resent).toEqual(["live-bytes"]);
    fake.nodeOk = false;
    expect(await resendCreates()).toBe(0);
  });

  it("resolves: a stored resolve whose blockhash may live is sent again as the same bytes; a dead, a recorded one, one for a voided market, or the word off, is not", async () => {
    const decision = async (status: string, bytes: string | null, height: bigint | null, resolvedAt: Date | null = null) =>
      fake.client.predictDecision.create({
        data: { marketId: await market({ status }), side: "yes", evidenceVersion: 1, values: [], decidedBy: "op", resolveSignature: bytes === null ? null : `sig-${bytes}`, resolveTransactionBase64: bytes === null ? null : Buffer.from(bytes).toString("base64"), resolveLastValidBlockHeight: height, resolvedAt },
      });
    await decision("awaiting_verification", "live-resolve", 150n);
    await decision("awaiting_verification", "dead-resolve", 90n);
    await decision("resolved", "done-resolve", 150n, NOW);
    await decision("awaiting_verification", null, null);
    // Voided while a resolve was stored: never sent again.
    await decision("void", "void-resolve", 150n);
    expect(await resendResolves()).toBe(1);
    expect(fake.resent).toEqual(["live-resolve"]);
    fake.resolveOn = false;
    expect(await resendResolves()).toBe(0);
    expect(fake.resent).toEqual(["live-resolve"]);
  });

  it("creates: nothing is sent again while the switch lacks the word create", async () => {
    await market({ status: "draft", createSignature: "sig-live", createTransactionBase64: Buffer.from("live-bytes").toString("base64"), createLastValidBlockHeight: 150n });
    fake.createOn = false;
    expect(await resendCreates()).toBe(0);
    expect(fake.resent).toEqual([]);
  });
});

describe("the three locks", () => {
  it("does nothing while the word `worker` is off, and asks no lease", async () => {
    fake.wordOn = false;
    await market({ closesAt: new Date(NOW.getTime() - 1_000) });
    expect(await runPredictLoop({ owner: "a" }, NOW)).toBe("off");
    expect(fake.leaseAsks).toEqual([]);
    expect(await fake.client.predictMarket.count({ where: { status: "closed" } })).toBe(0);
  });

  it("does nothing while another process leads", async () => {
    fake.leader = false;
    await market({ closesAt: new Date(NOW.getTime() - 1_000) });
    expect(await runPredictLoop({ owner: "b" }, NOW)).toBe("not_leader");
    expect(fake.leaseAsks).toEqual(["b"]);
    expect(await fake.client.predictMarket.count({ where: { status: "closed" } })).toBe(0);
  });

  it("a failed pass is said and never stops the next ones", async () => {
    fake.failPrices = true;
    await market({ closesAt: new Date(NOW.getTime() - 1_000) });
    await trade("old-pending", "pending", new Date(NOW.getTime() - 60_000));
    await market();
    expect(await runPredictLoop({ owner: "c" }, NOW)).toBe("ran");
    expect(await fake.client.predictMarket.count({ where: { status: "closed" } })).toBe(1);
    expect(fake.settled).toEqual(["old-pending"]);
  });

  it("a tick stops starting work well inside its lease: a slow node never lets it outlive the lease", async () => {
    let clock = 1_000_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      fake.onRead = () => {
        clock += 40_000;
      };
      for (let n = 0; n < 3; n += 1) await market();
      await trade("old-pending", "pending", new Date(NOW.getTime() - 60_000));
      expect(await runPredictLoop({ owner: "a" }, NOW)).toBe("ran");
      expect(fake.readingPasses).toBe(1);
      // Two reads spent 80 s of the 75 s budget: the third market waits, and so does the sweep.
      expect(await fake.client.predictPrice.count()).toBe(2);
      expect(fake.settled).toEqual([]);
    } finally {
      now.mockRestore();
    }
  });

  it("a process the host did not arm never starts the loop", () => {
    // The first tick starts at once; with the word off it ends there, so nothing outlives the test.
    fake.wordOn = false;
    fake.armed = false;
    expect(startPredictLoop()).toBe(false);
    fake.armed = true;
    expect(startPredictLoop()).toBe(true);
    // One loop per process.
    expect(startPredictLoop()).toBe(false);
    stopPredictLoop();
  });
});
