import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { deriveMarketPda } from "@pm-amm/sdk";
import { ComputeBudgetProgram, Keypair, LAMPORTS_PER_SOL, PublicKey, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "@/generated/prisma/client";

/**
 * THE OPERATOR ON A REAL POSTGRES (PGlite) WITH A SCRIPTED DEVNET NODE. What it
 * holds: a draft freezes its words and times and derives its address before anything is sent; a preview changes
 * nothing; a confirmation needs the preview's digest and a case reference, runs only if nothing changed, and is
 * audited; the create is signed once by the authority and STORED before any byte leaves; only a finalized read lists
 * the market or clears a create; a market is never voided while picks are open or after a resolve was sent.
 */
vi.mock("server-only", () => ({}));

const fake = vi.hoisted(() => ({
  client: null as unknown as PrismaClient,
  authority: null as unknown as import("@solana/web3.js").Keypair,
  keyOn: true,
  nodeOk: true,
  sendDown: false,
  lamports: 0n,
  collateral: 0n,
  accountAtMarket: false,
  /** Every broadcast's bytes, base64, with what the row held when they left. */
  sent: [] as { bytes: string; storedFirst: boolean }[],
  statuses: new Map<string, { slot: number; err: unknown; confirmationStatus: string }>(),
  finalizedHeight: 100,
  chainMarket: null as null | Record<string, unknown>,
  /** The words of Config predict.on that are on. */
  parts: new Set<string>(["create", "worker"]),
  /** What the authority holds of a market's seed on chain, and every take-back step built. */
  holding: { residuals: 0n, shares: 0n, yes: 0n, no: 0n },
  reclaims: [] as { step: string; shares: bigint; pairs: bigint }[],
  /** What the engine's simulated residuals claim says the position still owes (null: the simulation gave nothing). */
  pending: null as null | { yes: bigint; no: bigint },
  pendingReads: 0,
}));

vi.mock("@/lib/db", () => ({ db: () => fake.client }));
vi.mock("@/lib/observability/log", () => ({ log: () => undefined }));
vi.mock("./port/switches", () => ({ predictPartOn: async (part: string) => fake.parts.has(part) }));
vi.mock("./port/keys", () => ({ predictKey: (role: string) => (role === "authority" && fake.keyOn ? fake.authority : null) }));
vi.mock("./engine", async (original) => {
  const actual = await original<typeof import("./engine")>();
  return {
    ...actual,
    // The SDK's instructions are the engine adapter's (tested there); here the create is one small instruction.
    createMarketInstructions: async () => [ComputeBudgetProgram.setComputeUnitLimit({ units: 1_234 })],
    resolveInstructions: async () => [ComputeBudgetProgram.setComputeUnitLimit({ units: 4_321 })],
    readMarket: async () => fake.chainMarket,
    readSeedHolding: async () => fake.holding,
    pendingResiduals: async () => {
      fake.pendingReads += 1;
      return fake.pending;
    },
    reclaimInstructions: async (_connection: unknown, input: { step: string; shares: bigint; pairs: bigint }) => {
      fake.reclaims.push({ step: input.step, shares: input.shares, pairs: input.pairs });
      return [ComputeBudgetProgram.setComputeUnitLimit({ units: 5_555 })];
    },
  };
});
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
  // The test-dollar mint from the contract, never through ./engine: engine imports ./wall, and awaiting it from inside
  // this factory would wait on itself.
  const { TEST_USDC_MINT } = await import("@/lib/predict/contract");
  const COLLATERAL = new web3.PublicKey(TEST_USDC_MINT);
  const connection = {
    getBalance: async () => Number(fake.lamports),
    getAccountInfo: async (address: import("@solana/web3.js").PublicKey) => {
      if (address.equals(spl.getAssociatedTokenAddressSync(COLLATERAL, fake.authority.publicKey, true))) return tokenAccount(fake.collateral);
      return fake.accountAtMarket ? { data: Buffer.alloc(8), owner: web3.SystemProgram.programId, lamports: 1, executable: false, rentEpoch: 0 } : null;
    },
    getLatestBlockhash: async () => ({ blockhash: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", lastValidBlockHeight: 150 }),
    sendRawTransaction: async (bytes: Uint8Array) => {
      if (fake.sendDown) throw new Error("fetch failed: The operation was aborted due to timeout");
      const rows = [
        ...(await fake.client.predictMarket.findMany({ select: { createSignature: true } })).map((row) => row.createSignature),
        ...(await fake.client.predictDecision.findMany({ select: { resolveSignature: true } })).map((row) => row.resolveSignature),
        ...(await fake.client.predictOperatorAction.findMany({ where: { tool: "reclaim" }, select: { chainEvidence: true } })).map((row) => (row.chainEvidence as { signature?: string }).signature),
      ];
      const signature = bs58.encode(VersionedTransaction.deserialize(bytes).signatures[0]!);
      fake.sent.push({ bytes: Buffer.from(bytes).toString("base64"), storedFirst: rows.includes(signature) });
      return signature;
    },
    getEpochInfo: async () => ({ absoluteSlot: 1_000, blockHeight: fake.finalizedHeight, epoch: 1, slotIndex: 0, slotsInEpoch: 432_000 }),
    getSignatureStatuses: async (signatures: string[]) => ({ context: { slot: 1_001 }, value: signatures.map((signature) => fake.statuses.get(signature) ?? null) }),
  };
  return {
    ...actual,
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

const { PROGRAM } = await import("./engine");
const { draftMarket, draftSpec, executePredictOperator, MIN_LEAD_MS, PredictOperatorError, timesOf, utcText, wordsOf } = await import("./operator");

const NOW = new Date("2026-12-04T15:00:00.000Z");
const A = { key: `hl:0x${"a".repeat(40)}`, name: "Alpha", handle: "alpha", face: null, page: "/live/alpha" };
const B = { key: `hl:0x${"b".repeat(40)}`, name: "Bravo", handle: null, face: null, page: null };
const SPEC = { slug: "alpha-vs-bravo", category: "trader_vs", template: "head_to_head", round: false, subjects: [A, B], opensAt: NOW.toISOString(), pickMinutes: 360, windowMinutes: 1440, threshold: null, seedDollars: 200, instrument: null } as const;
const spec = (over: Record<string, unknown> = {}) => draftSpec.parse({ ...SPEC, ...over });
const ACTOR = "f".repeat(64);
const DOLLAR = 1_000_000n;

let pg: PGlite;
let server: PGLiteSocketServer;

beforeAll(async () => {
  fake.authority = Keypair.generate();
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
  await pg.exec(`DELETE FROM "PredictMarket"; DELETE FROM "PredictOperatorAction"; DELETE FROM "PredictDecision"; DELETE FROM "PredictEvidence";`);
  fake.keyOn = true;
  fake.parts = new Set(["create", "worker"]);
  fake.nodeOk = true;
  fake.sendDown = false;
  fake.lamports = BigInt(LAMPORTS_PER_SOL);
  fake.collateral = 1_000n * DOLLAR;
  fake.accountAtMarket = false;
  fake.sent = [];
  fake.statuses.clear();
  fake.finalizedHeight = 100;
  fake.chainMarket = null;
  fake.holding = { residuals: 0n, shares:0n, yes: 0n, no: 0n };
  fake.reclaims = [];
  fake.pending = null;
  fake.pendingReads = 0;
});

const row = async (id: string) => (await fake.client.predictMarket.findUnique({ where: { id } }))!;
const audits = () => fake.client.predictOperatorAction.findMany({ orderBy: { createdAt: "asc" } });
const rejects = async (promise: Promise<unknown>) => {
  try {
    await promise;
  } catch (error) {
    return error instanceof PredictOperatorError ? [error.status, error.code] : error;
  }
  return "resolved";
};
/** Preview, then confirm with the preview's digest. */
async function confirm(tool: "open" | "void" | "settle" | "reclaim", target: string, now = NOW) {
  const preview = await executePredictOperator({ tool, target }, ACTOR, now);
  if (!preview.dry || preview.change === null) throw new Error(`no change offered: ${preview.dry ? preview.says : "done"}`);
  return executePredictOperator({ tool, target, digest: preview.change.digest, ticket: "rehearsal-1" }, ACTOR, now);
}

describe("drafting a market", () => {
  it("freezes the words, the four times and the engine's address before anything is sent", async () => {
    const draft = await draftMarket(spec(), ACTOR, NOW);
    const stored = await row(draft.id);
    expect([stored.status, stored.createSignature, stored.yesMint, stored.seedMicro, stored.initialPriceBps, stored.authority, stored.createdBy]).toEqual(["draft", null, null, 200n * DOLLAR, 5_000, fake.authority.publicKey.toBase58(), ACTOR]);
    expect(stored.marketAddress).toBe(deriveMarketPda(PROGRAM, stored.engineMarketId).toBase58());
    expect([stored.opensAt, stored.closesAt, stored.measureFrom, stored.observesAt, stored.resolvesAfter].map((at) => at.toISOString())).toEqual([
      "2026-12-04T15:00:00.000Z", "2026-12-04T21:00:00.000Z", "2026-12-04T21:00:00.000Z", "2026-12-05T21:00:00.000Z", "2026-12-05T21:00:00.000Z",
    ]);
    expect(stored.question).toBe("Who earns more on Hyperliquid in the 24 hours after picks close: Alpha or Bravo?");
    expect(stored.rules).toMatchObject({ version: 1, comparator: "a_gt_b", threshold: null, tie: "no", windowMinutes: 1440, lateReadingMinutes: 120 });
    expect((stored.rules as { sentence: string }).sentence).toBe(
      "PNL reads each trader's all-time Hyperliquid perps PnL at 4 Dec 2026 21:00 UTC and at 5 Dec 2026 21:00 UTC, both traders in the same minute; open positions count at their current price. YES if Alpha's change is greater than Bravo's. A tie pays NO. If a reading is still missing two hours after 5 Dec 2026 21:00 UTC, the market is void and nothing is paid out.",
    );
    expect(stored.beneficiaries).toEqual([A.key, B.key]);
    expect(fake.sent).toEqual([]);
  });

  it("words a threshold market and a round from the same template", () => {
    const up = spec({ template: "threshold", subjects: [A], threshold: "0", slug: "alpha-up" });
    expect(wordsOf(up, timesOf(up)).question).toBe("Will Alpha finish the 24 hours after picks close in profit on Hyperliquid?");
    const round = spec({ round: true, windowMinutes: 15, pickMinutes: 6, slug: "round-1" });
    expect(wordsOf(round, timesOf(round)).question).toBe("Who earns more on Hyperliquid in the 15 minutes after picks close: Alpha or Bravo?");
    expect(utcText(new Date("2026-12-09T05:07:00Z"))).toBe("9 Dec 2026 05:07 UTC");
  });

  it("drafts a trader vs BTC: the coin as the second subject, its whole measurement frozen in the sentence, only the trader shares fees", async () => {
    const vs = spec({ template: "versus_asset", subjects: [A], instrument: "BTC", slug: "alpha-vs-btc", category: "perps" });
    const draft = await draftMarket(vs, ACTOR, NOW);
    const stored = await row(draft.id);
    expect(stored.template).toBe("versus_asset");
    expect(stored.question).toBe("Who gains more in the 24 hours after picks close: Alpha's Hyperliquid account or BTC?");
    expect(stored.subjects).toEqual([
      { kind: "trader", key: A.key, name: "Alpha", handle: "alpha", face: null, page: "/live/alpha" },
      { kind: "asset", key: "px:BTC", name: "BTC", handle: null, face: "/logos/tickers/BTC.png", page: null },
    ]);
    expect(stored.beneficiaries).toEqual([A.key]);
    expect(stored.instrument).toBe("BTC");
    expect(stored.rules).toMatchObject({ version: 1, source: "hyperliquid.portfolio", window: "allTime", measure: "return", comparator: "return_gt_asset", threshold: null, priceSource: "hyperliquid.oracle", tie: "no", unit: "return", lateReadingMinutes: 120 });
    const sentence = (stored.rules as { sentence: string }).sentence;
    for (const words of ["4 Dec 2026 21:00 UTC", "5 Dec 2026 21:00 UTC", "same minute", "a deposit never counts as profit", "A tie pays NO", "void and nothing is paid out", "oracle price"]) expect(sentence).toContain(words);
    const sol = spec({ template: "versus_asset", subjects: [A], instrument: "SOL", slug: "alpha-vs-sol" });
    expect(wordsOf(sol, timesOf(sol)).question).toBe("Who gains more in the 24 hours after picks close: Alpha's Hyperliquid account or SOL?");
  });

  it("takes a trader vs a coin only with one trader, no threshold, and BTC or SOL", () => {
    const vs = { template: "versus_asset", subjects: [A], instrument: "BTC", slug: "alpha-vs-btc" };
    expect(draftSpec.safeParse({ ...SPEC, ...vs }).success).toBe(true);
    for (const over of [{ subjects: [A, B] }, { threshold: "0" }, { instrument: "ETH" }, { instrument: null }, { instrument: "btc" }]) {
      expect([JSON.stringify(over), draftSpec.safeParse({ ...SPEC, ...vs, ...over }).success]).toEqual([JSON.stringify(over), false]);
    }
  });

  it("takes a trader's X picture as the perps board shows it, on pbs.twimg.com over https only", () => {
    expect(draftSpec.safeParse({ ...SPEC, subjects: [{ ...A, face: "https://pbs.twimg.com/profile_images/1712/abc_400x400.jpg" }, B] }).success).toBe(true);
    expect(draftSpec.safeParse({ ...SPEC, subjects: [{ ...A, face: "/api/img?u=1" }, B] }).success).toBe(true);
    // The board's avatarUrl for a pump-linked perps trader.
    expect(draftSpec.safeParse({ ...SPEC, subjects: [{ ...A, face: "https://socialimages.pump.fun/profile-images/0f081f8e/c0b86184" }, B] }).success).toBe(true);
    expect(draftSpec.safeParse({ ...SPEC, subjects: [{ ...A, face: "https://pump.mypinata.cloud/ipfs/bafybeifpcatpregf42py" }, B] }).success).toBe(true);
    for (const face of ["https://pump.mypinata.cloud.evil.example/ipfs/x", "http://socialimages.pump.fun/a", "https://evilpump.fun/a"]) {
      expect(draftSpec.safeParse({ ...SPEC, subjects: [{ ...A, face }, B] }).success).toBe(false);
    }
  });

  it("takes only a spec that makes sense", () => {
    for (const over of [{ subjects: [A] }, { subjects: [A, A] }, { threshold: "5" }, { template: "threshold", subjects: [A], threshold: null }, { round: true }, { windowMinutes: 15 }, { pickMinutes: 5 }, { seedDollars: 5 }, { slug: "Alpha" }, { category: "memes" }, { subjects: [{ ...A, key: "hl:0xABC" }, B] }, { subjects: [{ ...A, face: "https://evil.example/x.png" }, B] }, { subjects: [{ ...A, face: "http://pbs.twimg.com/profile_images/1/a.jpg" }, B] }, { subjects: [{ ...A, face: "https://pbs.twimg.com.evil.example/a.jpg" }, B] }, { extra: 1 }]) {
      expect([JSON.stringify(over).slice(0, 50), draftSpec.safeParse({ ...SPEC, ...over }).success]).toEqual([JSON.stringify(over).slice(0, 50), false]);
    }
  });

  it("refuses without an authority key, in the past, too close to the engine's floor, or on a taken slug", async () => {
    fake.keyOn = false;
    expect(await rejects(draftMarket(spec(), ACTOR, NOW))).toEqual([503, "no_authority"]);
    fake.keyOn = true;
    expect(await rejects(draftMarket(spec({ opensAt: new Date(NOW.getTime() - 10 * 60_000).toISOString() }), ACTOR, NOW))).toEqual([400, "invalid_request"]);
    // Picks close in 6 minutes minus one second: the engine would refuse it.
    expect(await rejects(draftMarket(spec({ pickMinutes: 6 }), ACTOR, new Date(NOW.getTime() + 1_000)))).toEqual([400, "invalid_request"]);
    await draftMarket(spec(), ACTOR, NOW);
    expect(await rejects(draftMarket(spec(), ACTOR, NOW))).toEqual([409, "slug_taken"]);
    expect(await fake.client.predictMarket.count()).toBe(1);
  });
});

describe("opening a market on Devnet", () => {
  it("previews with no side effect: no signature, no audit, nothing sent", async () => {
    const { id } = await draftMarket(spec(), ACTOR, NOW);
    const preview = await executePredictOperator({ tool: "open", target: id }, ACTOR, NOW);
    expect(preview).toMatchObject({ dry: true, change: { says: expect.stringContaining("seed it with 200 test dollars"), digest: expect.stringMatching(/^[a-f0-9]{64}$/) } });
    expect(preview.dry && preview.evidence.map((line) => line.label)).toEqual(["market", "authority SOL", "authority test dollars", "picks close"]);
    expect([(await row(id)).createSignature, (await audits()).length, fake.sent.length]).toEqual([null, 0, 0]);
  });

  it("signs once with the authority, stores the create BEFORE it leaves, sends those bytes, and audits it", async () => {
    const { id } = await draftMarket(spec(), ACTOR, NOW);
    const done = await confirm("open", id);
    const stored = await row(id);
    expect(done).toMatchObject({ dry: false, done: true, signature: stored.createSignature });
    expect(fake.sent).toEqual([{ bytes: stored.createTransactionBase64, storedFirst: true }]);
    const transaction = VersionedTransaction.deserialize(Buffer.from(stored.createTransactionBase64!, "base64"));
    expect(transaction.message.staticAccountKeys[0]!.toBase58()).toBe(fake.authority.publicKey.toBase58());
    expect(transaction.signatures).toHaveLength(1);
    expect([stored.status, stored.createLastValidBlockHeight]).toEqual(["draft", 150n]);
    const [audit] = await audits();
    expect(audit).toMatchObject({ tool: "open", target: id, actorFingerprint: ACTOR, ticket: "rehearsal-1", chainEvidence: { signature: stored.createSignature, lastValidBlockHeight: 150 } });
  });

  it("signs nothing while the switch lacks the word create, even with the admin token", async () => {
    const { id } = await draftMarket(spec(), ACTOR, NOW);
    fake.parts = new Set(["worker"]);
    await expect(confirm("open", id)).rejects.toMatchObject({ status: 409, code: "not_allowed" });
    expect(fake.sent).toEqual([]);
    expect((await row(id)).createSignature).toBeNull();
    expect(await audits()).toEqual([]);
  });

  it("keeps the create stored when no node takes it, and never builds a second one while it may land", async () => {
    const { id } = await draftMarket(spec(), ACTOR, NOW);
    fake.sendDown = true;
    const done = await confirm("open", id);
    expect(done.dry === false && done.says).toMatch(/Stored and not yet taken/);
    const signature = (await row(id)).createSignature;
    expect(signature).not.toBeNull();
    // Not final: the preview offers nothing, and certainly not a fresh create.
    const again = await executePredictOperator({ tool: "open", target: id }, ACTOR, NOW);
    expect(again).toMatchObject({ dry: true, change: null, says: expect.stringContaining("not final yet") });
    expect((await row(id)).createSignature).toBe(signature);
  });

  it("lists the market only once a finalized read shows the create, with its mints from the chain", async () => {
    const { id } = await draftMarket(spec(), ACTOR, NOW);
    await confirm("open", id);
    const stored = await row(id);
    const yesMint = Keypair.generate().publicKey;
    const noMint = Keypair.generate().publicKey;
    fake.chainMarket = { address: new PublicKey(stored.marketAddress), authority: fake.authority.publicKey, yesMint, noMint, endTs: Math.floor(stored.closesAt.getTime() / 1000) };
    fake.statuses.set(stored.createSignature!, { slot: 900, err: null, confirmationStatus: "confirmed" });
    expect(await executePredictOperator({ tool: "open", target: id }, ACTOR, NOW)).toMatchObject({ change: null });
    fake.statuses.set(stored.createSignature!, { slot: 900, err: null, confirmationStatus: "finalized" });
    await confirm("open", id);
    expect(await row(id)).toMatchObject({ status: "open", yesMint: yesMint.toBase58(), noMint: noMint.toBase58() });
    expect((await audits()).map((audit) => audit.tool)).toEqual(["open", "open"]);
  });

  it("records nothing when the account on chain is not this market's", async () => {
    const { id } = await draftMarket(spec(), ACTOR, NOW);
    await confirm("open", id);
    const stored = await row(id);
    fake.statuses.set(stored.createSignature!, { slot: 900, err: null, confirmationStatus: "finalized" });
    const right = { address: new PublicKey(stored.marketAddress), authority: fake.authority.publicKey, yesMint: Keypair.generate().publicKey, noMint: Keypair.generate().publicKey, endTs: Math.floor(stored.closesAt.getTime() / 1000) };
    for (const wrong of [{ authority: Keypair.generate().publicKey }, { endTs: right.endTs + 60 }, { address: Keypair.generate().publicKey }]) {
      fake.chainMarket = { ...right, ...wrong };
      expect(await executePredictOperator({ tool: "open", target: id }, ACTOR, NOW)).toMatchObject({ change: null, says: expect.stringContaining("not this market's") });
    }
    expect((await row(id)).status).toBe("draft");
  });

  it("clears a create the chain finalized past without it, and only then builds a fresh one", async () => {
    const { id } = await draftMarket(spec(), ACTOR, NOW);
    await confirm("open", id);
    const first = (await row(id)).createSignature;
    fake.finalizedHeight = 151;
    await confirm("open", id);
    expect((await row(id)).createSignature).toBeNull();
    await confirm("open", id);
    const second = (await row(id)).createSignature;
    expect(second).not.toBeNull();
    expect(fake.sent).toHaveLength(2);
    // Ed25519 is deterministic over the same message: a fresh build on the same blockhash may carry the same id. Either
    // way the earlier one was proven gone before this was built.
    expect([first, second].every((signature) => typeof signature === "string")).toBe(true);
  });

  it("refuses to open when it is too late, the authority is short, an account sits at the address, or the key is not the market's", async () => {
    const { id } = await draftMarket(spec(), ACTOR, NOW);
    const late = new Date((await row(id)).closesAt.getTime() - MIN_LEAD_MS + 1_000);
    expect(await executePredictOperator({ tool: "open", target: id }, ACTOR, late)).toMatchObject({ change: null, says: expect.stringContaining("Too late") });
    fake.lamports = BigInt(LAMPORTS_PER_SOL / 100);
    expect(await executePredictOperator({ tool: "open", target: id }, ACTOR, NOW)).toMatchObject({ change: null, says: expect.stringContaining("SOL") });
    fake.lamports = BigInt(LAMPORTS_PER_SOL);
    fake.collateral = 199n * DOLLAR;
    expect(await executePredictOperator({ tool: "open", target: id }, ACTOR, NOW)).toMatchObject({ change: null, says: expect.stringContaining("200-dollar seed") });
    fake.collateral = 1_000n * DOLLAR;
    fake.accountAtMarket = true;
    expect(await executePredictOperator({ tool: "open", target: id }, ACTOR, NOW)).toMatchObject({ change: null, says: expect.stringContaining("already exists") });
    fake.accountAtMarket = false;
    const before = fake.authority;
    fake.authority = Keypair.generate();
    expect(await executePredictOperator({ tool: "open", target: id }, ACTOR, NOW)).toMatchObject({ change: null, says: expect.stringContaining("not this market's authority") });
    fake.authority = before;
    fake.nodeOk = false;
    expect(await executePredictOperator({ tool: "open", target: id }, ACTOR, NOW)).toMatchObject({ change: null, says: expect.stringContaining("No Devnet node") });
    expect([fake.sent.length, (await audits()).length]).toEqual([0, 0]);
  });

  it("confirms only with the preview's own digest and a case reference, and only once", async () => {
    const { id } = await draftMarket(spec(), ACTOR, NOW);
    const preview = await executePredictOperator({ tool: "open", target: id }, ACTOR, NOW);
    const digest = preview.dry && preview.change !== null ? preview.change.digest : "";
    expect(await rejects(executePredictOperator({ tool: "open", target: id, digest }, ACTOR, NOW))).toEqual([400, "invalid_request"]);
    expect(await rejects(executePredictOperator({ tool: "open", target: id, digest: `${digest.slice(0, 32)}${"0".repeat(32)}`, ticket: "x-1" }, ACTOR, NOW))).toEqual([409, "state_changed"]);
    await executePredictOperator({ tool: "open", target: id, digest, ticket: "x-1" }, ACTOR, NOW);
    // The same digest again: the market changed under it (its create is stored).
    expect(await rejects(executePredictOperator({ tool: "open", target: id, digest, ticket: "x-1" }, ACTOR, NOW))).toEqual([409, "state_changed"]);
    expect([fake.sent.length, (await audits()).length]).toEqual([1, 1]);
    expect(await rejects(executePredictOperator({ tool: "open", target: "nosuchmarket1" }, ACTOR, NOW))).toEqual([404, "not_found"]);
  });
});

describe("settling a market (the result service)", () => {
  /** A listed market with both readings stored: A moved `a` (start, end), B moved `b`. */
  async function readyToSettle(values: { a: [string, string]; b: [string, string] } = { a: ["100", "250.5"], b: ["-20", "40"] }) {
    const { id } = await draftMarket(spec(), ACTOR, NOW);
    const stored = await row(id);
    await fake.client.predictMarket.update({ where: { id }, data: { status: "awaiting_verification", createSignature: "sig-create", yesMint: Keypair.generate().publicKey.toBase58(), noMint: Keypair.generate().publicKey.toBase58() } });
    for (const [subject, [start, end]] of [[A.key, values.a], [B.key, values.b]] as const) {
      for (const [observation, value, at] of [["start", start, stored.measureFrom], ["end", end, stored.observesAt]] as const) {
        await fake.client.predictEvidence.create({ data: { marketId: id, subject, observation, role: observation, sourceAt: at, readAt: at, value, sha256: "0".repeat(64) } });
      }
    }
    fake.chainMarket = { address: new PublicKey(stored.marketAddress), authority: fake.authority.publicKey, endTs: Math.floor(stored.closesAt.getTime() / 1000), resolved: false, winningSide: 0 };
    return { id, at: new Date(stored.resolvesAfter.getTime() + 60_000) };
  }
  const decision = (id: string) => fake.client.predictDecision.findUnique({ where: { marketId: id } });

  it("decides from the stored readings only, after its time, behind the word resolve; stores the resolve with the decision BEFORE it leaves; records it once final", async () => {
    const { id, at } = await readyToSettle();
    expect(await executePredictOperator({ tool: "settle", target: id }, ACTOR, NOW)).toMatchObject({ change: null, says: expect.stringContaining("Not before") });
    // Without the word: nothing signed, nothing decided.
    expect(await rejects(confirm("settle", id, at))).toEqual([409, "not_allowed"]);
    expect([fake.sent, await decision(id)]).toEqual([[], null]);

    fake.parts = new Set(["create", "worker", "resolve"]);
    const preview = await executePredictOperator({ tool: "settle", target: id }, ACTOR, at);
    // A moved +150.5, B +60: YES.
    expect(preview).toMatchObject({ dry: true, says: "Both readings are stored: YES wins." });
    expect(preview.dry && preview.evidence.slice(0, 2).map((line) => line.value)).toEqual(["100 -> 250.5 (change 150.5)", "-20 -> 40 (change 60)"]);
    const done = await confirm("settle", id, at);
    const decided = (await decision(id))!;
    expect(decided).toMatchObject({ side: "yes", evidenceVersion: 1, decidedBy: ACTOR, resolvedAt: null, resolveLastValidBlockHeight: 150n });
    expect(done).toMatchObject({ dry: false, signature: decided.resolveSignature });
    expect(fake.sent).toEqual([{ bytes: decided.resolveTransactionBase64, storedFirst: true }]);
    expect(VersionedTransaction.deserialize(Buffer.from(decided.resolveTransactionBase64!, "base64")).message.staticAccountKeys[0]!.toBase58()).toBe(fake.authority.publicKey.toBase58());

    // Not final yet: nothing to confirm, and certainly not a second resolve.
    expect(await executePredictOperator({ tool: "settle", target: id }, ACTOR, at)).toMatchObject({ change: null, says: expect.stringContaining("not final yet") });
    fake.statuses.set(decided.resolveSignature!, { slot: 900, err: null, confirmationStatus: "finalized" });
    await confirm("settle", id, at);
    expect((await row(id)).status).toBe("resolved");
    expect((await decision(id))!.resolvedAt).toEqual(at);
    expect(await executePredictOperator({ tool: "settle", target: id }, ACTOR, at)).toMatchObject({ change: null, says: "This market is resolved." });
    expect((await audits()).map((audit) => audit.tool)).toEqual(["settle", "settle"]);
    expect(fake.sent).toHaveLength(1);
  });

  it("a tie pays NO; a missing reading settles nothing; a market not yet awaiting verification is refused", async () => {
    const tie = await readyToSettle({ a: ["0", "10.10"], b: ["5", "15.1"] });
    expect(await executePredictOperator({ tool: "settle", target: tie.id }, ACTOR, tie.at)).toMatchObject({ says: "Both readings are stored: NO wins." });
    await fake.client.predictEvidence.deleteMany({ where: { marketId: tie.id, subject: B.key, observation: "end" } });
    expect(await executePredictOperator({ tool: "settle", target: tie.id }, ACTOR, tie.at)).toMatchObject({ change: null, says: expect.stringContaining("not complete") });
    await fake.client.predictMarket.update({ where: { id: tie.id }, data: { status: "observing" } });
    expect(await executePredictOperator({ tool: "settle", target: tie.id }, ACTOR, tie.at)).toMatchObject({ change: null, says: expect.stringContaining("settles once both readings are stored") });
  });

  it("settles a trader vs BTC from its six stored rows: the account values decide with the PnL, and the preview shows both returns", async () => {
    const { id } = await draftMarket(spec({ template: "versus_asset", subjects: [A], instrument: "BTC", slug: "alpha-vs-btc" }), ACTOR, NOW);
    const stored = await row(id);
    await fake.client.predictMarket.update({ where: { id }, data: { status: "awaiting_verification", createSignature: "sig-create", yesMint: Keypair.generate().publicKey.toBase58(), noMint: Keypair.generate().publicKey.toBase58() } });
    const put = (subject: string, observation: string, value: string, at: Date) =>
      fake.client.predictEvidence.create({ data: { marketId: id, subject, observation, role: observation.endsWith(":equity") ? "equity" : observation, sourceAt: at, readAt: at, value, sha256: "0".repeat(64) } });
    // The trader loses 2 %, BTC loses 7 %.
    await put(A.key, "start", "50000", stored.measureFrom);
    await put(A.key, "start:equity", "80000", stored.measureFrom);
    await put("px:BTC", "start", "43000", stored.measureFrom);
    await put(A.key, "end", "48400", stored.observesAt);
    await put("px:BTC", "end", "39990", stored.observesAt);
    fake.chainMarket = { address: new PublicKey(stored.marketAddress), authority: fake.authority.publicKey, endTs: Math.floor(stored.closesAt.getTime() / 1000), resolved: false, winningSide: 0 };
    const at = new Date(stored.resolvesAfter.getTime() + 60_000);
    fake.parts = new Set(["create", "worker", "resolve"]);
    // The end's account value is missing: nothing is decided.
    expect(await executePredictOperator({ tool: "settle", target: id }, ACTOR, at)).toMatchObject({ change: null, says: expect.stringContaining("not complete") });
    await put(A.key, "end:equity", "78400", stored.observesAt);
    const preview = await executePredictOperator({ tool: "settle", target: id }, ACTOR, at);
    expect(preview).toMatchObject({ dry: true, says: "Both readings are stored: YES wins." });
    expect(preview.dry && preview.evidence.slice(0, 2).map((line) => line.value)).toEqual(["50000 -> 48400 (change -1600, return -0.02)", "43000 -> 39990 (change -3010, return -0.07)"]);
    await confirm("settle", id, at);
    expect((await fake.client.predictDecision.findUnique({ where: { marketId: id } }))?.side).toBe("yes");
  });

  it("a market the chain already shows resolved is recorded when it matches the readings, refused when it does not; never resolved twice", async () => {
    const { id, at } = await readyToSettle();
    fake.parts = new Set(["create", "worker", "resolve"]);
    fake.chainMarket = { ...fake.chainMarket!, resolved: true, winningSide: 2 };
    expect(await executePredictOperator({ tool: "settle", target: id }, ACTOR, at)).toMatchObject({ change: null, says: expect.stringContaining("investigate") });
    fake.chainMarket = { ...fake.chainMarket!, resolved: true, winningSide: 1 };
    await confirm("settle", id, at);
    expect(await decision(id)).toMatchObject({ side: "yes", decidedBy: "chain", resolveSignature: null, resolvedAt: at });
    expect((await row(id)).status).toBe("resolved");
    expect(fake.sent).toEqual([]);
  });

  it("a resolve the chain finalized past without it is cleared, and only then a fresh one is signed", async () => {
    const { id, at } = await readyToSettle();
    fake.parts = new Set(["create", "worker", "resolve"]);
    await confirm("settle", id, at);
    const first = (await decision(id))!;
    fake.finalizedHeight = 151;
    const cleared = await executePredictOperator({ tool: "settle", target: id }, ACTOR, at);
    expect(cleared).toMatchObject({ says: "The resolve never landed.", change: { says: expect.stringContaining("Clear the stored resolve") } });
    await confirm("settle", id, at);
    expect(await decision(id)).toMatchObject({ side: "yes", resolveSignature: null });
    fake.finalizedHeight = 100;
    await confirm("settle", id, at);
    expect((await decision(id))!.resolveSignature).not.toBeNull();
    expect(fake.sent).toHaveLength(2);
    expect(first.side).toBe("yes");
  });
});

describe("voiding a market", () => {
  it("voids an unsent draft, or a listed market whose reading is still missing two hours past its time; never one with picks open, a decision or a resolve", async () => {
    const draft = await draftMarket(spec(), ACTOR, NOW);
    await confirm("void", draft.id);
    expect((await row(draft.id)).status).toBe("void");

    const listed = await draftMarket(spec({ slug: "alpha-vs-bravo-2" }), ACTOR, NOW);
    await fake.client.predictMarket.update({ where: { id: listed.id }, data: { status: "open", createSignature: "sig1" } });
    expect(await executePredictOperator({ tool: "void", target: listed.id }, ACTOR, NOW)).toMatchObject({ change: null, says: expect.stringContaining("never voided while people can pick") });
    const afterClose = new Date((await row(listed.id)).closesAt.getTime() + 1);
    await fake.client.predictDecision.create({ data: { marketId: listed.id, side: "no", evidenceVersion: 1, values: [], decidedBy: ACTOR, resolveSignature: "resolve1" } });
    expect(await executePredictOperator({ tool: "void", target: listed.id }, ACTOR, afterClose)).toMatchObject({ change: null, says: expect.stringContaining("resolve was sent") });
    await fake.client.predictDecision.deleteMany({});
    // Picks closed, but the reading is not late yet: the frozen rule gives it two hours past the observation time.
    const listedRow = await row(listed.id);
    const measureFrom = listedRow.measureFrom.getTime();
    const observesAt = listedRow.observesAt.getTime();
    const notLate = async (at: number) =>
      expect(await executePredictOperator({ tool: "void", target: listed.id }, ACTOR, new Date(at))).toMatchObject({ change: null, says: expect.stringContaining("not late yet") });
    await notLate(afterClose.getTime());
    // No start reading yet: two hours after the start reading's own time it is late (no need to wait out the window).
    await notLate(measureFrom + 119 * 60_000);
    // The start reading stored: the end reading's time counts.
    for (const subject of [A.key, B.key]) {
      await fake.client.predictEvidence.create({ data: { marketId: listed.id, subject, observation: "start", role: "start", sourceAt: new Date(measureFrom), readAt: new Date(measureFrom), value: "1", sha256: "0".repeat(64) } });
    }
    await notLate(measureFrom + 121 * 60_000);
    await notLate(observesAt + 119 * 60_000);
    // At the deadline itself a reading may still be taken (result.ts): void only after it.
    await notLate(observesAt + 120 * 60_000);
    const late = new Date(observesAt + 120 * 60_000 + 1);
    // A decision stored means the reading came: never void then, even with no resolve sent.
    await fake.client.predictDecision.create({ data: { marketId: listed.id, side: "yes", evidenceVersion: 1, values: [], decidedBy: ACTOR } });
    expect(await executePredictOperator({ tool: "void", target: listed.id }, ACTOR, late)).toMatchObject({ change: null, says: expect.stringContaining("result is decided") });
    await fake.client.predictDecision.deleteMany({});
    // A decision written between the preview and the confirm wins over the void.
    const preview = await executePredictOperator({ tool: "void", target: listed.id }, ACTOR, late);
    if (!preview.dry || preview.change === null) throw new Error("no change offered");
    await fake.client.predictDecision.create({ data: { marketId: listed.id, side: "yes", evidenceVersion: 1, values: [], decidedBy: ACTOR } });
    await expect(executePredictOperator({ tool: "void", target: listed.id, digest: preview.change.digest, ticket: "rehearsal-1" }, ACTOR, late)).rejects.toBeTruthy();
    expect((await row(listed.id)).status).toBe("open");
    await fake.client.predictDecision.deleteMany({});
    // The end reading stored between the preview and the confirm wins over the void too (checked under the row lock).
    const before = await executePredictOperator({ tool: "void", target: listed.id }, ACTOR, late);
    if (!before.dry || before.change === null) throw new Error("no change offered");
    const ends = [A.key, B.key].map((subject) => ({ marketId: listed.id, subject, observation: "end", role: "end", sourceAt: new Date(observesAt), readAt: new Date(observesAt), value: "2", sha256: "0".repeat(64) }));
    await fake.client.predictEvidence.createMany({ data: ends });
    await expect(executePredictOperator({ tool: "void", target: listed.id, digest: before.change.digest, ticket: "rehearsal-2" }, ACTOR, late)).rejects.toBeTruthy();
    expect((await row(listed.id)).status).toBe("open");
    await fake.client.predictEvidence.deleteMany({ where: { marketId: listed.id, observation: "end" } });
    // The narrowest gap: the end reading lands after the confirm's own re-check read, before its write. The check
    // repeated under the row lock still sees it.
    const gap = await executePredictOperator({ tool: "void", target: listed.id }, ACTOR, late);
    if (!gap.dry || gap.change === null) throw new Error("no change offered");
    const read = fake.client.predictEvidence.findMany.bind(fake.client.predictEvidence);
    const spy = vi.spyOn(fake.client.predictEvidence, "findMany").mockImplementation((async (args: Parameters<typeof read>[0]) => {
      const answer = await read(args);
      spy.mockRestore();
      await fake.client.predictEvidence.createMany({ data: ends });
      return answer;
    }) as never);
    await expect(executePredictOperator({ tool: "void", target: listed.id, digest: gap.change.digest, ticket: "rehearsal-3" }, ACTOR, late)).rejects.toBeTruthy();
    expect((await row(listed.id)).status).toBe("open");
    // Both readings stored: the result exists, and the market is never voided, however late.
    expect(await executePredictOperator({ tool: "void", target: listed.id }, ACTOR, new Date(observesAt + 48 * 3_600_000))).toMatchObject({ change: null, says: expect.stringContaining("never voided") });
    await fake.client.predictEvidence.deleteMany({ where: { marketId: listed.id, observation: "end" } });
    await confirm("void", listed.id, late);
    expect((await row(listed.id)).status).toBe("void");
    expect((await audits()).map((audit) => audit.tool)).toEqual(["void", "void"]);
  });

  it("a round whose start reading never came is void once the round's own end has passed (a start is never taken after it)", async () => {
    const { id } = await draftMarket(spec({ slug: "alpha-vs-bravo-round", round: true, windowMinutes: 15 }), ACTOR, NOW);
    await fake.client.predictMarket.update({ where: { id }, data: { status: "closed", createSignature: "sig-round" } });
    const stored = await row(id);
    // The start's deadline is one minute before the end reading's time, not two hours after its own.
    expect(await executePredictOperator({ tool: "void", target: id }, ACTOR, new Date(stored.observesAt.getTime() - 60_000))).toMatchObject({ change: null, says: expect.stringContaining("not late yet") });
    await confirm("void", id, new Date(stored.observesAt.getTime() - 60_000 + 1));
    expect((await row(id)).status).toBe("void");
  });

  it("leaves a draft with a stored create to open, which decides what it became", async () => {
    const { id } = await draftMarket(spec(), ACTOR, NOW);
    await confirm("open", id);
    expect(await executePredictOperator({ tool: "void", target: id }, ACTOR, NOW)).toMatchObject({ change: null, says: expect.stringContaining("settle it with open first") });
  });
});

describe("taking the seed back (reclaim)", () => {
  /** A listed market (its create landed) in `status`; `after` is a moment past its close. */
  async function listed(status = "observing") {
    const { id } = await draftMarket(spec(), ACTOR, NOW);
    const stored = await row(id);
    await fake.client.predictMarket.update({ where: { id }, data: { status, createSignature: "sig-create", yesMint: Keypair.generate().publicKey.toBase58(), noMint: Keypair.generate().publicKey.toBase58() } });
    fake.chainMarket = { address: new PublicKey(stored.marketAddress), authority: fake.authority.publicKey, endTs: Math.floor(stored.closesAt.getTime() / 1000), resolved: false, winningSide: 0 };
    fake.parts = new Set(["create", "worker", "resolve"]);
    return { id, after: new Date(stored.closesAt.getTime() + 60_000) };
  }

  it("signs no step while the switch lacks resolve, even with the admin token; recording needs no word", async () => {
    const { id, after } = await listed();
    fake.parts = new Set(["create", "worker"]);
    fake.holding = { residuals: 0n, shares: 7n, yes: 0n, no: 0n };
    const preview = await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after);
    const refused = await rejects(executePredictOperator({ tool: "reclaim", target: id, digest: (preview as { change: { digest: string } }).change.digest, ticket: "x-1" }, ACTOR, after));
    expect(refused).toEqual([409, "not_allowed"]);
    expect([fake.sent.length, fake.reclaims.length, (await audits()).length]).toEqual([0, 0, 0]);
    fake.holding = { residuals: 0n, shares: 0n, yes: 0n, no: 0n };
    await confirm("reclaim", id, after);
    expect((await row(id)).seedReclaimedAt).toEqual(after);
  });

  it("claims an open position's excess before anything is recorded, and the excess is bound into the digest", async () => {
    const { id, after } = await listed();
    fake.holding = { residuals: 3n * DOLLAR, shares: 0n, yes: 0n, no: 0n };
    const preview = await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after);
    expect(preview).toMatchObject({ change: { says: expect.stringContaining("Claim the LP position's 3 YES and NO tokens") } });
    fake.holding = { residuals: 2n * DOLLAR, shares: 0n, yes: 0n, no: 0n };
    expect(await rejects(executePredictOperator({ tool: "reclaim", target: id, digest: (preview as { change: { digest: string } }).change.digest, ticket: "x-1" }, ACTOR, after))).toEqual([409, "state_changed"]);
    await confirm("reclaim", id, after);
    expect(fake.reclaims.map((built) => built.step)).toEqual(["residuals"]);
    finalize((await lastStep()).signature);
    fake.holding = { residuals: 0n, shares: 0n, yes: 0n, no: 0n };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: { says: "Record the seed as taken back." } });
  });
  it("after the result never builds a withdraw (the engine refuses it): the residuals claim the engine reports, then the pairs; nothing while that amount is unread", async () => {
    // A short life on Devnet: a resolved market's withdraw was refused six times (MarketAlreadyResolved),
    // while its stored excess read 0 and the simulated residuals claim paid yes=49236129, no=50808202.
    const { id, after } = await listed("resolved");
    fake.chainMarket = { ...fake.chainMarket!, resolved: true, winningSide: 2 };
    fake.holding = { residuals: 0n, shares: 14_073_748_835_532_800_000_000n, yes: 0n, no: 0n };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: null, says: expect.stringContaining("could not be read") });
    expect([fake.sent.length, fake.reclaims.length, (await audits()).length]).toEqual([0, 0, 0]);
    fake.pending = { yes: 49_236_129n, no: 50_808_202n };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: { says: "Claim the LP position's 100.044331 YES and NO tokens. Run reclaim again to redeem the matched pairs." } });
    await confirm("reclaim", id, after);
    expect(fake.reclaims.map((built) => built.step)).toEqual(["residuals"]);
    finalize((await lastStep()).signature);
    // The shares stay on a resolved market; what they owed is now in the authority's YES and NO accounts.
    fake.pending = { yes: 0n, no: 0n };
    fake.holding = { residuals: 0n, shares: 14_073_748_835_532_800_000_000n, yes: 49_236_129n, no: 50_808_202n };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: { says: "Redeem 49.236129 matched YES+NO pairs for 49.236129 test dollars." } });
    await confirm("reclaim", id, after);
    finalize((await lastStep()).signature);
    fake.holding = { residuals: 0n, shares: 14_073_748_835_532_800_000_000n, yes: 0n, no: 1_572_073n };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: { says: expect.stringContaining("Claim 1.572073 test dollars") } });
    await confirm("reclaim", id, after);
    finalize((await lastStep()).signature);
    fake.holding = { residuals: 0n, shares: 14_073_748_835_532_800_000_000n, yes: 0n, no: 0n };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: { says: "Record the seed as taken back." } });
    expect(fake.reclaims.map((built) => built.step)).toEqual(["residuals", "redeem", "claim"]);
  });

  it("before the result never asks the engine for pending residuals: the withdraw pays them", async () => {
    const { id, after } = await listed();
    fake.holding = { residuals: 0n, shares: 7n, yes: 0n, no: 0n };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: { says: expect.stringContaining("Withdraw the seed's liquidity") } });
    expect(fake.pendingReads).toBe(0);
  });

  const lastStep = async () => (await audits()).filter((audit) => audit.tool === "reclaim").at(-1)!.chainEvidence as { signature: string; step: string };
  const finalize = (signature: string) => fake.statuses.set(signature, { slot: 900, err: null, confirmationStatus: "finalized" });

  it("never while picks are open, never for a draft, never without the market's own key", async () => {
    const { id, after } = await listed("open");
    fake.holding = { residuals: 0n, shares:5n, yes: 0n, no: 0n };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, NOW)).toMatchObject({ change: null, says: expect.stringContaining("Picks are open until") });
    fake.keyOn = false;
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: null, says: expect.stringContaining("not this market's authority") });
    fake.keyOn = true;
    const { id: draft } = await draftMarket(spec({ slug: "a-draft" }), ACTOR, NOW);
    expect(await executePredictOperator({ tool: "reclaim", target: draft }, ACTOR, after)).toMatchObject({ change: null, says: expect.stringContaining("only a listed market") });
    fake.chainMarket = { ...fake.chainMarket!, authority: Keypair.generate().publicKey };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: null, says: expect.stringContaining("not this market's") });
    expect([fake.sent.length, fake.reclaims.length, (await audits()).length]).toEqual([0, 0, 0]);
  });

  it("withdraws, then redeems the pairs, then waits for the result and claims: each step from the chain, audited BEFORE it leaves, never a new one while the last may land", async () => {
    const { id, after } = await listed();
    // 1. The seed's shares: withdraw them all.
    fake.holding = { residuals: 0n, shares:14_073_748_835_532_800_000_000n, yes: 0n, no: 0n };
    const preview = await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after);
    expect(preview).toMatchObject({ dry: true, change: { says: expect.stringContaining("Withdraw the seed's liquidity") } });
    expect([fake.sent.length, (await audits()).length]).toEqual([0, 0]);
    const done = await confirm("reclaim", id, after);
    const first = await lastStep();
    expect(done).toMatchObject({ dry: false, done: true, signature: first.signature });
    expect(first).toMatchObject({ step: "withdraw", shares: "14073748835532800000000", lastValidBlockHeight: 150 });
    expect(fake.sent).toEqual([{ bytes: expect.any(String), storedFirst: true }]);
    const transaction = VersionedTransaction.deserialize(Buffer.from(fake.sent[0]!.bytes, "base64"));
    expect([transaction.message.staticAccountKeys[0]!.toBase58(), transaction.signatures.length]).toEqual([fake.authority.publicKey.toBase58(), 1]);

    // Not final: nothing new is built, even though the chain already shows the tokens back.
    fake.holding = { residuals: 0n, shares:0n, yes: 41_290_119n, no: 59_799_999n };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: null, says: expect.stringContaining("not final yet") });

    // 2. Final: redeem the matched pairs.
    finalize(first.signature);
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: { says: "Redeem 41.290119 matched YES+NO pairs for 41.290119 test dollars." } });
    await confirm("reclaim", id, after);
    const second = await lastStep();
    expect(second).toMatchObject({ step: "redeem", pairs: "41290119" });
    finalize(second.signature);

    // 3. One side left: it waits for the result.
    fake.holding = { residuals: 0n, shares:0n, yes: 0n, no: 18_509_880n };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: null, says: expect.stringContaining("one side only (18.50988 NO)") });
    fake.chainMarket = { ...fake.chainMarket!, resolved: true, winningSide: 2 };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: { says: expect.stringContaining("Claim 18.50988 test dollars") } });
    fake.chainMarket = { ...fake.chainMarket!, resolved: true, winningSide: 1 };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: { says: expect.stringContaining("Burn the losing side") } });
    await confirm("reclaim", id, after);
    const third = await lastStep();
    expect(third.step).toBe("claim");
    finalize(third.signature);

    // The market row names the latest step.
    expect((await row(id)).seedReclaimSignature).toBe(third.signature);

    // 4. Nothing left: recorded once, audited, then nothing more to do.
    fake.holding = { residuals: 0n, shares:0n, yes: 0n, no: 0n };
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: { says: "Record the seed as taken back." } });
    await confirm("reclaim", id, after);
    expect((await row(id)).seedReclaimedAt).toEqual(after);
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: null, says: "Nothing of the seed is left to take back." });
    expect(fake.reclaims.map((built) => built.step)).toEqual(["withdraw", "redeem", "claim"]);
    expect(fake.sent.every((one) => one.storedFirst)).toBe(true);
    expect((await row(id)).status).toBe("observing");
  });

  it("a confirmation binds to what the chain held: a step that landed in between refuses the old digest, nothing sent", async () => {
    const { id, after } = await listed("void");
    fake.holding = { residuals: 0n, shares:7n, yes: 0n, no: 0n };
    const preview = await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after);
    const digest = preview.dry && preview.change !== null ? preview.change.digest : "";
    fake.holding = { residuals: 0n, shares:0n, yes: 3n, no: 3n };
    expect(await rejects(executePredictOperator({ tool: "reclaim", target: id, digest, ticket: "x-1" }, ACTOR, after))).toEqual([409, "state_changed"]);
    // The same step with other amounts: the operator approved 41 pairs, not 30.
    fake.holding = { residuals: 0n, shares:0n, yes: 41n * DOLLAR, no: 60n * DOLLAR };
    const redeem = await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after);
    const approved = redeem.dry && redeem.change !== null ? redeem.change.digest : "";
    fake.holding = { residuals: 0n, shares:0n, yes: 30n * DOLLAR, no: 60n * DOLLAR };
    expect(await rejects(executePredictOperator({ tool: "reclaim", target: id, digest: approved, ticket: "x-1" }, ACTOR, after))).toEqual([409, "state_changed"]);
    expect([fake.sent.length, fake.reclaims.length, (await audits()).length]).toEqual([0, 0, 0]);
  });

  it("a step the chain finalized past without it lets a fresh one be built; a step no node took stays audited", async () => {
    const { id, after } = await listed("resolved");
    fake.holding = { residuals: 0n, shares:7n, yes: 0n, no: 0n };
    fake.sendDown = true;
    const done = await confirm("reclaim", id, after);
    expect(done.dry === false && done.says).toMatch(/not yet taken by a node/);
    expect((await audits()).length).toBe(1);
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: null, says: expect.stringContaining("not final yet") });
    fake.sendDown = false;
    fake.finalizedHeight = 151;
    await confirm("reclaim", id, after);
    expect(fake.reclaims.map((built) => built.step)).toEqual(["withdraw", "withdraw"]);
    expect((await audits()).length).toBe(2);
  });

  it("refuses when the authority cannot pay for the step, or no node answers", async () => {
    const { id, after } = await listed();
    fake.holding = { residuals: 0n, shares:7n, yes: 0n, no: 0n };
    fake.lamports = BigInt(LAMPORTS_PER_SOL / 1_000);
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: null, says: expect.stringContaining("too little SOL") });
    fake.lamports = BigInt(LAMPORTS_PER_SOL);
    fake.nodeOk = false;
    expect(await executePredictOperator({ tool: "reclaim", target: id }, ACTOR, after)).toMatchObject({ change: null, says: expect.stringContaining("No Devnet node") });
    expect(fake.sent.length).toBe(0);
  });
});
