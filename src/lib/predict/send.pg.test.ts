import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { createAssociatedTokenAccountIdempotentInstruction, createAssociatedTokenAccountInstruction, getAssociatedTokenAddressSync } from "@solana/spl-token";
import { ComputeBudgetProgram, Keypair, PublicKey, TransactionInstruction, TransactionMessage, VersionedTransaction } from "@solana/web3.js";
import bs58 from "bs58";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import type { PrismaClient } from "@/generated/prisma/client";
import { PREDICT_PROGRAM_ID } from "@/lib/predict/contract";

/**
 * SEND AND SETTLE ON A REAL POSTGRES (PGlite) WITH A SCRIPTED NODE. An earlier unanswered send can land before a
 * retry returns AlreadyProcessed, so the stored signature stays pending and the finalized status on Devnet is read
 * before any failure is declared. The cases send the SAME signed bytes more than once, the way a double press, a retry
 * and a reloaded ticket do, replies in any order (once the signature is stored, every send answers pending), and check
 * what the row says and what the chain was sent.
 */

vi.mock("server-only", () => ({}));

type Status = { slot: number; err: unknown; confirmationStatus: "processed" | "confirmed" | "finalized" };
/** `late-blockhash`: the node takes the bytes in, holds its reply until the test releases it, then says the
 *  blockhash is gone (a reply that arrives after another request's copy of the same bytes). */
type NodeReply = "ok" | "timeout" | "already" | "refuse" | "blockhash" | "late-blockhash";
const fake = vi.hoisted(() => ({
  client: null as unknown as PrismaClient,
  fund: null as unknown as import("@solana/web3.js").Keypair,
  replies: [] as NodeReply[],
  /** Every broadcast, as `<node>:<base64>`. */
  sent: [] as string[],
  statuses: new Map<string, { slot: number; err: unknown; confirmationStatus: string }>(),
  finalizedHeight: 100,
  finalizedSlot: 1_000,
  /** The status answer's context slot; null = the finalized root plus one (an honest, current view). */
  statusContext: null as number | null,
  reads: [] as string[],
  nodeOk: true,
  /** Nodes that answer nothing at all (timeouts): the primary first, then the backup. */
  down: new Set<string>(),
  late: null as null | { entered: () => void; release: Promise<void> },
  /** Runs inside the node check, before it answers: what another request did meanwhile. */
  meanwhile: null as null | (() => Promise<void>),
}));

vi.mock("@/lib/db", () => ({ db: () => fake.client }));
vi.mock("@/lib/observability/log", () => ({ log: () => undefined }));
vi.mock("./port/keys", () => ({ predictKey: (role: string) => (role === "fund" ? fake.fund : null), forgetPredictKeys: () => undefined }));
vi.mock("./wall", async (original) => {
  const actual = await original<typeof import("./wall")>();
  const timeout = () => new Error("fetch failed: The operation was aborted due to timeout");
  const nodeNamed = (name: string) => ({
    sendRawTransaction: async (bytes: Uint8Array) => {
      if (fake.down.has(name)) throw timeout();
      fake.sent.push(`${name}:${Buffer.from(bytes).toString("base64")}`);
      const reply = fake.replies.shift() ?? "ok";
      if (reply === "timeout") throw timeout();
      if (reply === "already") throw new Error("failed to send transaction: Transaction simulation failed: This transaction has already been processed");
      if (reply === "refuse") throw new Error("failed to send transaction: Transaction simulation failed: Error processing Instruction 1: custom program error: 0x1771");
      if (reply === "blockhash") throw new Error("failed to send transaction: Transaction simulation failed: Blockhash not found");
      if (reply === "late-blockhash") {
        fake.late?.entered();
        await fake.late?.release;
        throw new Error("failed to send transaction: Transaction simulation failed: Blockhash not found");
      }
      return "ignored";
    },
    getEpochInfo: async () => {
      if (fake.down.has(name)) throw timeout();
      fake.reads.push(`${name}:root`);
      return { absoluteSlot: fake.finalizedSlot, blockHeight: fake.finalizedHeight, epoch: 1, slotIndex: 0, slotsInEpoch: 432_000 };
    },
    getSignatureStatuses: async (signatures: string[]) => {
      if (fake.down.has(name)) throw timeout();
      fake.reads.push(`${name}:status`);
      return { context: { slot: fake.statusContext ?? fake.finalizedSlot + 1 }, value: signatures.map((signature) => fake.statuses.get(signature) ?? null) };
    },
  });
  const nodes = [
    { url: "https://primary.devnet.example", connection: nodeNamed("primary") },
    { url: "https://backup.devnet.example", connection: nodeNamed("backup") },
  ];
  return {
    ...actual,
    // The primary is cached as Devnet (the sticky case): devnetNode hands it out without asking it anything.
    devnetNode: async () => {
      await fake.meanwhile?.();
      return fake.nodeOk ? { ok: true, ...nodes[0] } : { ok: false, reason: "node_unanswered" };
    },
    // The wall's own failover shape: every node in turn, the next one on a thrown error.
    withDevnet: async <T,>(_purpose: string, call: (connection: never) => Promise<T>) => {
      if (!fake.nodeOk) return { ok: false, reason: "node_unanswered" };
      let error: unknown;
      for (const node of nodes) {
        try {
          return { ok: true, value: await call(node.connection as never) };
        } catch (caught) {
          error = caught;
        }
      }
      return { ok: false, reason: "node_unanswered", error };
    },
  };
});

vi.stubEnv("PNL_PREDICT_RELAY_SECRET", "predict-relay-secret-for-tests-only-0123456789");

const { checkSigned, coSign, messageHashOf, predictTag, classifyBroadcastError } = await import("./relay");
const { sendTrade, settlePending } = await import("./send");
const { RENT_RATIONS, SEND_RATIONS } = await import("./rations");
const { CLAIM_DISCRIMINATOR, SWAP_DISCRIMINATOR, SWAP_DIRECTIONS } = await import("./engine");

/** The engine's swap data: `direction` (IDL order), the amount in and the minimum out. */
const swapData = (direction: (typeof SWAP_DIRECTIONS)[number], amountIn = 10_000_000n, minOut = 1n): Buffer => {
  const data = Buffer.alloc(25);
  SWAP_DISCRIMINATOR.copy(data, 0);
  data[8] = SWAP_DIRECTIONS.indexOf(direction);
  data.writeBigUInt64LE(amountIn, 9);
  data.writeBigUInt64LE(minOut, 17);
  return data;
};
/** The engine call each build row's kind carries (every row below is on the NO side). */
const CALL_OF = { buy: swapData("usdc_to_no"), sell: swapData("no_to_usdc"), claim: Buffer.concat([CLAIM_DISCRIMINATOR, Buffer.alloc(8)]) } as const;

const LAST_VALID = 150;
let pg: PGlite;
let server: PGLiteSocketServer;
let visitor: Keypair;
let nextHash = 1;

beforeAll(async () => {
  fake.fund = Keypair.generate();
  pg = new PGlite();
  server = new PGLiteSocketServer({ db: pg, host: "127.0.0.1", port: 0, maxConnections: 4 });
  await server.start();
  const { PrismaPg } = await import("@prisma/adapter-pg");
  const { PrismaClient } = await import("@/generated/prisma/client");
  fake.client = new PrismaClient({ adapter: new PrismaPg({ connectionString: `postgresql://postgres:postgres@${server.getServerConn()}/postgres`, max: 2 }) });
  await pg.exec(readFileSync("prisma/sql/2026-12-05-zz-predict.sql", "utf8"));
  await pg.exec(readFileSync("prisma/sql/2026-12-05-zzz-predict-operator-and-rations.sql", "utf8"));
  // Production's Postgres runs in UTC, and the Prisma adapter writes times without a zone: the raw seeds below must
  // be read the same way, not in this machine's zone.
  await pg.exec("SET TIME ZONE 'UTC'");
});

afterAll(async () => {
  await fake.client.$disconnect();
  await server.stop();
  await pg.close();
});

beforeEach(async () => {
  await pg.exec(`DELETE FROM "PredictTrade"`);
  visitor = Keypair.generate();
  fake.replies = [];
  fake.sent = [];
  fake.statuses.clear();
  fake.finalizedHeight = 100;
  fake.finalizedSlot = 1_000;
  fake.statusContext = null;
  fake.reads = [];
  fake.nodeOk = true;
  fake.down.clear();
  fake.meanwhile = null;
});

/**
 * What the build route does: compile with the fund wallet as fee payer, tag the message, record the row. The engine
 * call is the row kind's own unless `calls` names others (the data of each engine instruction, in order).
 */
async function build(
  wallet = visitor,
  kind: "buy" | "sell" | "claim" = "buy",
  over: { networkHash?: string; rentLamports?: bigint; calls?: Buffer[] } = {},
): Promise<{ transaction: string; tag: string; messageHash: string }> {
  const blockhash = bs58.encode(new Uint8Array(32).fill(nextHash++));
  const engineCalls = (over.calls ?? [CALL_OF[kind]]).map(
    (data) => new TransactionInstruction({ programId: new PublicKey(PREDICT_PROGRAM_ID), keys: [{ pubkey: wallet.publicKey, isSigner: true, isWritable: true }], data }),
  );
  const message = new TransactionMessage({ payerKey: fake.fund.publicKey, recentBlockhash: blockhash, instructions: [ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), ...engineCalls] }).compileToV0Message();
  const transaction = new VersionedTransaction(message);
  const tag = predictTag(transaction);
  if (tag === null) throw new Error("no relay secret in the test");
  const messageHash = messageHashOf(message.serialize());
  await fake.client.predictTrade.create({
    data: { marketId: "m1", kind, wallet: visitor.publicKey.toBase58(), walletKind: "demo", side: "no", amountInMicro: 10_000_000n, minOutMicro: 1n, messageHash, lastValidBlockHeight: BigInt(LAST_VALID), networkHash: over.networkHash ?? null, rentLamports: over.rentLamports ?? null },
  });
  // The visitor's wallet signs the bytes as they are.
  transaction.sign([wallet]);
  return { transaction: Buffer.from(transaction.serialize()).toString("base64"), tag, messageHash };
}

const rowOf = (messageHash: string) => fake.client.predictTrade.findUniqueOrThrow({ where: { messageHash } });
const finalized = (slot = 120, err: unknown = null): Status => ({ slot, err, confirmationStatus: "finalized" });

describe("the same signed bytes, sent again (retry, double press, reload)", () => {
  it("unanswered first send, then a retry the node REFUSES: the answer stays pending and the landed trade is never called failed", async () => {
    const signed = await build();
    fake.replies = ["timeout", "timeout"]; // neither node answers
    const first = await sendTrade(signed);
    expect(first).toMatchObject({ ok: true, state: "pending" });
    const signature = (first as { signature: string }).signature;
    expect(await rowOf(signed.messageHash)).toMatchObject({ state: "pending", signature });

    // The unanswered copy lands; the retry's simulation now fails (the node sees the state after it).
    fake.statuses.set(signature, finalized());
    fake.replies = ["refuse"];
    const retry = await sendTrade(signed);
    expect(retry).toEqual({ ok: true, signature, state: "pending" });
    // The node's refusal is kept as evidence, not as a verdict.
    const afterRetry = await rowOf(signed.messageHash);
    expect(afterRetry).toMatchObject({ state: "pending", signature });
    expect(afterRetry.errorDetail).toContain("custom program error");

    // Every broadcast (two nodes on the first send, the primary on the retry) carried the identical bytes, with the
    // one stored signature.
    expect(fake.sent.map((entry) => entry.split(":")[0])).toEqual(["primary", "backup", "primary"]);
    expect(new Set(fake.sent.map((entry) => entry.slice(entry.indexOf(":") + 1))).size).toBe(1);

    expect(await settlePending(signature)).toEqual({ state: "landed", kind: "buy" });
    expect(await rowOf(signed.messageHash)).toMatchObject({ state: "landed", slot: 120n });
  });

  it("a retry that hears AlreadyProcessed or Blockhash not found answers pending, never refused_by_network or expired", async () => {
    const signed = await build();
    fake.replies = ["timeout"];
    const { signature } = (await sendTrade(signed)) as { signature: string };
    for (const reply of ["already", "blockhash", "refuse"] as const) {
      fake.replies = [reply];
      expect(await sendTrade(signed)).toEqual({ ok: true, signature, state: "pending" });
    }
    expect((await rowOf(signed.messageHash)).state).toBe("pending");
  });

  it("reload: the ticket resends its stored bytes after a send that was answered; same signature, settled by the chain", async () => {
    const signed = await build();
    const sent = (await sendTrade(signed)) as { signature: string };
    fake.replies = ["already"];
    const resumed = await sendTrade(signed);
    expect(resumed).toEqual({ ok: true, signature: sent.signature, state: "pending" });
    expect(await settlePending(sent.signature)).toEqual({ state: "pending", kind: "buy" });
    fake.statuses.set(sent.signature, finalized(130));
    expect(await settlePending(sent.signature)).toEqual({ state: "landed", kind: "buy" });
    // A resend after it landed still answers with the same id and changes nothing.
    expect(await sendTrade(signed)).toEqual({ ok: true, signature: sent.signature, state: "pending" });
    expect((await rowOf(signed.messageHash)).state).toBe("landed");
  });

  it("two presses at once: one stores the signature first, the other is a retry; one signature, one row", async () => {
    const signed = await build();
    fake.replies = ["timeout", "timeout"];
    const [a, b] = await Promise.all([sendTrade(signed), sendTrade(signed)]);
    expect(a).toMatchObject({ ok: true, state: "pending" });
    expect(b).toMatchObject({ ok: true, state: "pending" });
    expect((a as { signature: string }).signature).toBe((b as { signature: string }).signature);
    expect(await fake.client.predictTrade.count()).toBe(1);
  });

  it("two presses, replies out of order: the FIRST request's late 'Blockhash not found' arrives after the second's copy was taken and finalized; both answer pending, the chain says landed", async () => {
    const signed = await build();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    fake.late = { entered: entered.resolve, release: release.promise };
    fake.replies = ["late-blockhash", "ok"];

    const first = sendTrade(signed);
    await entered.promise; // the first request stored the signature and is waiting on its node
    expect((await rowOf(signed.messageHash)).state).toBe("pending");
    const second = await sendTrade(signed); // the second submits the same bytes and the node takes them
    expect(second).toMatchObject({ ok: true, state: "pending" });
    const { signature } = second as { signature: string };
    fake.statuses.set(signature, finalized(125)); // that copy finalizes
    release.resolve(); // now the first request's node answers, late
    const original = await first;

    expect(original).toEqual({ ok: true, signature, state: "pending" });
    expect(fake.sent).toEqual([fake.sent[0], fake.sent[0]]);
    expect(await settlePending(signature)).toEqual({ state: "landed", kind: "buy" });
    fake.late = null;
  });
});

describe("a primary node that stops answering never pins a trade on itself", () => {
  it("the same signed bytes go on to the backup when the cached primary times out", async () => {
    const signed = await build();
    fake.down.add("primary");
    const answer = await sendTrade(signed);
    expect(answer).toMatchObject({ ok: true, state: "pending" });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]!.startsWith("backup:")).toBe(true);
  });

  it("an unanswered primary moves the send on; an answering primary ends it there", async () => {
    const signed = await build();
    fake.replies = ["timeout", "ok"];
    await sendTrade(signed);
    expect(fake.sent.map((entry) => entry.split(":")[0])).toEqual(["primary", "backup"]);
    expect(fake.sent[0]!.slice("primary:".length)).toBe(fake.sent[1]!.slice("backup:".length));

    fake.sent = [];
    fake.replies = ["refuse"];
    await sendTrade(signed);
    expect(fake.sent.map((entry) => entry.split(":")[0])).toEqual(["primary"]);
  });

  it("the status read goes on to the backup too, and settles the trade there", async () => {
    const signed = await build();
    const { signature } = (await sendTrade(signed)) as { signature: string };
    fake.statuses.set(signature, finalized(140));
    fake.down.add("primary");
    fake.reads = [];
    expect(await settlePending(signature)).toEqual({ state: "landed", kind: "buy" });
    expect(fake.reads).toEqual(["backup:root", "backup:status"]);
  });

  it("with every node silent the trade simply stays pending", async () => {
    const signed = await build();
    fake.replies = ["timeout"];
    const { signature } = (await sendTrade(signed)) as { signature: string };
    fake.down.add("primary");
    fake.down.add("backup");
    expect(await sendTrade(signed)).toEqual({ ok: true, signature, state: "pending" });
    expect(await settlePending(signature)).toEqual({ state: "pending", kind: "buy" });
  });
});

describe("only a finalized chain read declares a failure", () => {
  it("a FIRST send the node refuses still answers pending with its signature; the chain alone fails it, once finalized past its height", async () => {
    const signed = await build();
    fake.replies = ["refuse"];
    const answer = await sendTrade(signed);
    const row = await rowOf(signed.messageHash);
    expect(answer).toEqual({ ok: true, signature: row.signature, state: "pending" });
    expect(row.state).toBe("pending");
    expect(row.signature).not.toBeNull();
    expect(row.errorDetail).toContain("custom program error");

    fake.finalizedHeight = LAST_VALID; // not past it yet
    expect(await settlePending(row.signature!)).toEqual({ state: "pending", kind: "buy" });
    fake.finalizedHeight = LAST_VALID + 1;
    expect(await settlePending(row.signature!)).toEqual({ state: "failed", kind: "buy" });
    expect(await rowOf(signed.messageHash)).toMatchObject({ state: "failed", errorDetail: "expired: never landed" });
  });

  it("a first send on a dead blockhash answers pending too; expiry is the status path's word", async () => {
    const signed = await build();
    fake.replies = ["blockhash"];
    const answer = await sendTrade(signed);
    const row = await rowOf(signed.messageHash);
    expect(answer).toEqual({ ok: true, signature: row.signature, state: "pending" });
    expect(row).toMatchObject({ state: "pending" });
    expect(row.errorDetail).toContain("Blockhash not found");
    fake.finalizedHeight = LAST_VALID + 1;
    expect(await settlePending(row.signature!)).toEqual({ state: "failed", kind: "buy" });
  });

  it("reads the finalized root BEFORE the signature: past its height but found finalized is landed, not expired", async () => {
    const signed = await build();
    const { signature } = (await sendTrade(signed)) as { signature: string };
    fake.finalizedHeight = LAST_VALID + 50;
    fake.statuses.set(signature, finalized(149));
    fake.reads = [];
    expect(await settlePending(signature)).toEqual({ state: "landed", kind: "buy" });
    expect(fake.reads).toEqual(["primary:root", "primary:status"]);
  });

  it("a stale status view never expires a trade: 'not found' counts only from a view at or past the finalized root", async () => {
    const signed = await build();
    const { signature } = (await sendTrade(signed)) as { signature: string };
    fake.finalizedHeight = LAST_VALID + 1; // past the trade's last valid height
    fake.finalizedSlot = 5_000;
    fake.statusContext = 1; // the node's status view lags far behind its own root
    expect(await settlePending(signature)).toEqual({ state: "pending", kind: "buy" });
    expect((await rowOf(signed.messageHash)).state).toBe("pending");
    fake.statusContext = 4_999; // still one slot short of the root
    expect(await settlePending(signature)).toEqual({ state: "pending", kind: "buy" });
    fake.statusContext = 5_000; // at the root: now the absence is proven
    expect(await settlePending(signature)).toEqual({ state: "failed", kind: "buy" });
  });

  it("seen but not finalized stays pending even past its height; finalized with an error is failed on chain", async () => {
    const signed = await build();
    const { signature } = (await sendTrade(signed)) as { signature: string };
    fake.finalizedHeight = LAST_VALID + 10;
    fake.statuses.set(signature, { slot: 149, err: null, confirmationStatus: "confirmed" });
    expect(await settlePending(signature)).toEqual({ state: "pending", kind: "buy" });
    fake.statuses.set(signature, finalized(149, { InstructionError: [1, { Custom: 6001 }] }));
    expect(await settlePending(signature)).toEqual({ state: "failed", kind: "buy" });
    expect((await rowOf(signed.messageHash)).errorDetail).toContain("failed on chain");
  });

  it("no node: a built trade stays built (nothing left this server), a pending one stays pending", async () => {
    const signed = await build();
    fake.nodeOk = false;
    expect(await sendTrade(signed)).toEqual({ ok: false, code: "refused_by_network" });
    expect(await rowOf(signed.messageHash)).toMatchObject({ state: "built", signature: null });
    expect(fake.sent).toHaveLength(0);

    fake.nodeOk = true;
    fake.replies = ["timeout"];
    const { signature } = (await sendTrade(signed)) as { signature: string };
    fake.nodeOk = false;
    expect(await sendTrade(signed)).toEqual({ ok: true, signature, state: "pending" });
  });
});

describe("one pick in flight per wallet and market", () => {
  it("a second buy built on another blockhash waits while the first is on its way; it may go once the first settled or 180 s passed", async () => {
    const first = await build();
    const second = await build();
    expect(first.messageHash).not.toBe(second.messageHash);
    const sent = await sendTrade(first);
    expect(sent).toMatchObject({ ok: true, state: "pending" });
    expect(await sendTrade(second)).toEqual({ ok: false, code: "in_flight" });
    // Refused before anything left: the second keeps no signature and nothing more was broadcast.
    expect(await rowOf(second.messageHash)).toMatchObject({ state: "built", signature: null });
    expect(fake.sent).toHaveLength(1);
    // The first settles (landed): the second may go.
    await fake.client.predictTrade.update({ where: { messageHash: first.messageHash }, data: { state: "landed" } });
    expect(await sendTrade(second)).toMatchObject({ ok: true, state: "pending" });
  });

  it("a buy pending for over 180 s no longer holds the next one back; a claim never waits on a buy", async () => {
    const first = await build();
    await sendTrade(first);
    // 90 s is no longer enough: a phone's wallet app and a slow node together can take longer.
    await fake.client.predictTrade.update({ where: { messageHash: first.messageHash }, data: { sentAt: new Date(Date.now() - 91_000) } });
    expect(await sendTrade(await build())).toEqual({ ok: false, code: "in_flight" });
    await fake.client.predictTrade.update({ where: { messageHash: first.messageHash }, data: { sentAt: new Date(Date.now() - 181_000) } });
    expect(await sendTrade(await build())).toMatchObject({ ok: true, state: "pending" });
    const claim = await build(visitor, "claim");
    expect(await sendTrade(claim)).toMatchObject({ ok: true, state: "pending" });
  });

  it("two different buys pressed at once: exactly one goes, the other waits", async () => {
    const [a, b] = [await build(), await build()];
    const answers = await Promise.all([sendTrade(a), sendTrade(b)]);
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    expect(answers.filter((answer) => !answer.ok && answer.code === "in_flight")).toHaveLength(1);
  });

  it("a send whose node check fails answers pending when its twin stored the signature meanwhile, and refuses when none did", async () => {
    const signed = await build();
    const checked = checkSigned(signed.transaction, signed.tag);
    if (!checked.ok) throw new Error(checked.reason);
    const { signature } = coSign(checked.value);
    fake.nodeOk = false;
    expect(await sendTrade(signed)).toEqual({ ok: false, code: "refused_by_network" });
    expect(await rowOf(signed.messageHash)).toMatchObject({ state: "built", signature: null });
    fake.meanwhile = async () => {
      await fake.client.predictTrade.update({ where: { messageHash: signed.messageHash }, data: { state: "pending", signature, sentAt: new Date() } });
    };
    expect(await sendTrade(signed)).toEqual({ ok: true, signature, state: "pending" });
  });
});

describe("everybody's rations, counted at send from picks actually sent", () => {
  /** A time on send's own clock. */
  const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();
  /** `count` picks already sent `minutesAgo`, from other wallets. */
  const sentPicks = (count: number, over: { networkHash?: string; rent?: boolean; minutesAgo?: number; kind?: string; source?: string } = {}) =>
    pg.exec(`INSERT INTO "PredictTrade" ("id", "marketId", "kind", "wallet", "walletKind", "state", "source", "networkHash", "rentLamports", "sentAt", "createdAt")
      SELECT 'seed-' || g || '-' || ${nextHash++}, 'm2', '${over.kind ?? "buy"}', 'w' || g, 'demo', 'booked', '${over.source ?? "relay"}', ${over.networkHash ? `'${over.networkHash}'` : "NULL"}, ${over.rent ? 2_039_280 : 0},
        '${ago(over.minutesAgo ?? 10)}', '${ago((over.minutesAgo ?? 10) + 1)}'
      FROM generate_series(1, ${count}) AS g`);

  it("a network that sent its hour's picks waits; another network still sends", async () => {
    await sentPicks(SEND_RATIONS.perNetworkHour, { networkHash: "net-busy" });
    const busy = await build(visitor, "buy", { networkHash: "net-busy" });
    expect(await sendTrade(busy)).toEqual({ ok: false, code: "rate_limited" });
    expect(await rowOf(busy.messageHash)).toMatchObject({ state: "built", signature: null });
    expect(fake.sent).toHaveLength(0);
    expect(await sendTrade(await build(visitor, "buy", { networkHash: "net-quiet" }))).toMatchObject({ ok: true, state: "pending" });
  });

  it("everybody's hour of picks full: picks pause; an hour later they go again; a claim never counts or waits", async () => {
    await sentPicks(SEND_RATIONS.perHour);
    expect(await sendTrade(await build(visitor, "buy", { networkHash: "net-a" }))).toEqual({ ok: false, code: "picks_paused" });
    expect(await sendTrade(await build(visitor, "claim", { networkHash: "net-a" }))).toMatchObject({ ok: true, state: "pending" });
    await pg.exec(`UPDATE "PredictTrade" SET "sentAt" = '${ago(61)}' WHERE "marketId" = 'm2'`);
    expect(await sendTrade(await build(visitor, "buy", { networkHash: "net-a" }))).toMatchObject({ ok: true, state: "pending" });
  });

  it("sells PNL sent count in everybody's hour like picks (PNL paid each one's fee); a sell waits when it is full", async () => {
    await sentPicks(SEND_RATIONS.perHour, { kind: "sell" });
    expect(await sendTrade(await build(visitor, "buy", { networkHash: "net-a" }))).toEqual({ ok: false, code: "picks_paused" });
    expect(await sendTrade(await build(visitor, "sell", { networkHash: "net-a" }))).toEqual({ ok: false, code: "picks_paused" });
    expect(await sendTrade(await build(visitor, "claim", { networkHash: "net-a" }))).toMatchObject({ ok: true, state: "pending" });
  });

  it("direct engine buys that discovery booked never fill PNL's rations", async () => {
    await sentPicks(SEND_RATIONS.perHour, { source: "sweep" });
    expect(await sendTrade(await build(visitor, "buy", { networkHash: "net-a" }))).toMatchObject({ ok: true, state: "pending" });
  });

  it("everybody's hour of rent full: a pick PNL pays rent for waits; one whose wallet pays its own goes", async () => {
    await sentPicks(RENT_RATIONS.perHour, { rent: true });
    const rented = await build(visitor, "buy", { networkHash: "net-a", rentLamports: 4_078_560n });
    expect(await sendTrade(rented)).toEqual({ ok: false, code: "pick_limit" });
    expect(fake.sent).toHaveLength(0);
    expect(await sendTrade(await build(visitor, "buy", { networkHash: "net-a", rentLamports: 0n }))).toMatchObject({ ok: true, state: "pending" });
  });

  it("picks built and never sent do not count", async () => {
    await pg.exec(`INSERT INTO "PredictTrade" ("id", "marketId", "kind", "wallet", "walletKind", "state", "networkHash", "rentLamports")
      SELECT 'idle-' || g, 'm2', 'buy', 'w' || g, 'demo', 'built', 'net-a', 2039280 FROM generate_series(1, ${SEND_RATIONS.perNetworkHour + RENT_RATIONS.perHour}) AS g`);
    expect(await sendTrade(await build(visitor, "buy", { networkHash: "net-a", rentLamports: 4_078_560n }))).toMatchObject({ ok: true, state: "pending" });
  });
});

describe("the fund wallet signs as fee payer and account funder only", () => {
  /** A message this server could have tagged (another process holding the relay secret, say), signed by the visitor. */
  const signedWith = (instructions: TransactionInstruction[]) => {
    const message = new TransactionMessage({ payerKey: fake.fund.publicKey, recentBlockhash: bs58.encode(new Uint8Array(32).fill(7)), instructions }).compileToV0Message();
    const transaction = new VersionedTransaction(message);
    const tag = predictTag(transaction)!;
    transaction.sign([visitor]);
    return checkSigned(Buffer.from(transaction.serialize()).toString("base64"), tag);
  };
  const engine = (keys: PublicKey[], data: Buffer = CALL_OF.buy) =>
    new TransactionInstruction({ programId: new PublicKey(PREDICT_PROGRAM_ID), keys: [{ pubkey: visitor.publicKey, isSigner: true, isWritable: true }, ...keys.map((pubkey) => ({ pubkey, isSigner: false, isWritable: true }))], data });
  const mint = () => Keypair.generate().publicKey;

  it("passes the shape the build makes: a compute limit, account creates the fund wallet funds, the engine's call", () => {
    const yes = mint();
    const answer = signedWith([
      ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
      createAssociatedTokenAccountIdempotentInstruction(fake.fund.publicKey, getAssociatedTokenAddressSync(yes, visitor.publicKey), visitor.publicKey, yes),
      engine([]),
    ]);
    expect(answer.ok).toBe(true);
  });

  it("refuses a compute-unit PRICE (the fund wallet would pay it), an engine call naming the fund wallet, and a create it does not fund", () => {
    const yes = mint();
    const refused = { ok: false, reason: "foreign_instruction" };
    expect(signedWith([ComputeBudgetProgram.setComputeUnitPrice({ microLamports: 1_000_000_000 }), engine([])])).toEqual(refused);
    expect(signedWith([engine([fake.fund.publicKey])])).toEqual(refused);
    // The fund wallet as the new account's OWNER (its rent and its tokens): never.
    expect(signedWith([createAssociatedTokenAccountIdempotentInstruction(visitor.publicKey, getAssociatedTokenAddressSync(yes, fake.fund.publicKey), fake.fund.publicKey, yes), engine([])])).toEqual(refused);
    // The plain (non-idempotent) create, or any other instruction of that program: never.
    expect(signedWith([createAssociatedTokenAccountInstruction(fake.fund.publicKey, getAssociatedTokenAddressSync(yes, visitor.publicKey), visitor.publicKey, yes), engine([])])).toEqual(refused);
  });

  it("co-signs only a buy, a sell or a claim: never a switch between sides or another engine instruction, and hands back what each call does", () => {
    const refused = { ok: false, reason: "foreign_instruction" };
    for (const [direction, call] of [["usdc_to_yes", "buy:yes"], ["usdc_to_no", "buy:no"], ["yes_to_usdc", "sell:yes"], ["no_to_usdc", "sell:no"]] as const) {
      const answer = signedWith([engine([], swapData(direction))]);
      if (!answer.ok) throw new Error(answer.reason);
      expect(answer.value.calls.map((one) => `${one.kind}:${one.side}`)).toEqual([call]);
    }
    expect(signedWith([engine([], CALL_OF.claim)])).toMatchObject({ ok: true, value: { calls: [{ kind: "claim", side: null }] } });
    expect(signedWith([engine([], swapData("yes_to_no"))])).toEqual(refused);
    expect(signedWith([engine([], swapData("no_to_yes"))])).toEqual(refused);
    // Another engine instruction (here a bare byte, or a swap cut short), never.
    expect(signedWith([engine([], Buffer.from([9]))])).toEqual(refused);
    expect(signedWith([engine([], swapData("no_to_usdc").subarray(0, 24))])).toEqual(refused);
  });
});

describe("a sell: sent like a pick, and only the call its build row names (decision 4 of the sell dispatch)", () => {
  it("a tagged sell is co-signed and sent once its signature is stored; it settles like any trade", async () => {
    const signed = await build(visitor, "sell");
    const answer = await sendTrade(signed);
    expect(answer).toMatchObject({ ok: true, state: "pending" });
    const { signature } = answer as { signature: string };
    expect(await rowOf(signed.messageHash)).toMatchObject({ kind: "sell", state: "pending", signature });
    expect(fake.sent).toHaveLength(1);
    fake.statuses.set(signature, finalized(130));
    expect(await settlePending(signature)).toEqual({ state: "landed", kind: "sell" });
  });

  it.each([
    ["a buy under a sell row", "sell", [CALL_OF.buy]],
    ["the other side's sell", "sell", [swapData("yes_to_usdc")]],
    ["a sell under a buy row", "buy", [CALL_OF.sell]],
    ["a sell under a claim row", "claim", [CALL_OF.sell]],
    ["a switch between sides", "sell", [swapData("no_to_yes")]],
    ["two calls", "sell", [CALL_OF.sell, CALL_OF.sell]],
    ["a claim and a sell together", "claim", [CALL_OF.claim, CALL_OF.sell]],
  ] as const)("refuses %s before the fund wallet signs", async (_what, kind, calls) => {
    const signed = await build(visitor, kind, { calls: [...calls] });
    expect(await sendTrade(signed)).toEqual({ ok: false, code: "not_prepared_here" });
    expect(await rowOf(signed.messageHash)).toMatchObject({ state: "built", signature: null });
    expect(fake.sent).toHaveLength(0);
  });

  it("a sell waits while the wallet's pick in that market is on its way, and a pick waits on a sell", async () => {
    await sendTrade(await build(visitor, "buy"));
    expect(await sendTrade(await build(visitor, "sell"))).toEqual({ ok: false, code: "in_flight" });
    await pg.exec(`UPDATE "PredictTrade" SET "state" = 'landed'`);
    expect(await sendTrade(await build(visitor, "sell"))).toMatchObject({ ok: true, state: "pending" });
    expect(await sendTrade(await build(visitor, "buy"))).toEqual({ ok: false, code: "in_flight" });
  });
});

describe("what send refuses before the fund wallet signs", () => {
  it("bytes changed after the build, a build never recorded, and another wallet's bytes", async () => {
    const signed = await build();
    const bytes = Buffer.from(signed.transaction, "base64");
    bytes[bytes.length - 2] ^= 1; // the engine call's last data byte (the last byte is the empty lookup table count)
    expect(await sendTrade({ transaction: bytes.toString("base64"), tag: signed.tag })).toEqual({ ok: false, code: "not_prepared_here" });

    await pg.exec(`DELETE FROM "PredictTrade"`);
    expect(await sendTrade(signed)).toEqual({ ok: false, code: "not_prepared_here" });

    const stranger = Keypair.generate();
    const theirs = await build(stranger); // the row names `visitor`, the bytes are signed by `stranger`
    expect(await sendTrade(theirs)).toEqual({ ok: false, code: "wrong_wallet" });
    expect(fake.sent).toHaveLength(0);
  });
});

describe("the node's wording, sorted (relay.ts)", () => {
  it.each([
    ["Transaction simulation failed: This transaction has already been processed", { ok: true, already: true }],
    ["AlreadyProcessed", { ok: true, already: true }],
    ["Transaction simulation failed: Blockhash not found", "expired"],
    ["custom program error: 0x1", "refused"],
    ["Attempt to debit an account but found no record of a prior credit. insufficient funds", "refused"],
    ["429 Too Many Requests", "unanswered"],
    ["fetch failed", "unanswered"],
  ])("%s", (text, expected) => {
    const answer = classifyBroadcastError(text);
    if (typeof expected === "string") expect(answer).toMatchObject({ ok: false, reason: expected });
    else expect(answer).toEqual(expected);
  });
});
