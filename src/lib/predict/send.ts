import "server-only";

import { Prisma } from "@/generated/prisma/client";

import { db } from "@/lib/db";
import { log } from "@/lib/observability/log";
import type { PredictErrorCode, SendRequest } from "@/lib/predict/contract";

import { picksSentCounts, RENT_RATIONS, rentSentCounts, SEND_RATIONS } from "./rations";
import { broadcast, checkSigned, coSign, readSignature, type BroadcastAnswer, type ChainVerdict, type RelayRefusal } from "./relay";
import { devnetNode, withDevnet } from "./wall";

class Unanswered extends Error {}

/**
 * The same signed bytes to every walled node in turn until one answers (a cached primary that times out must not keep
 * the backup from seeing them). An unanswered node moves the send on to the next; a node
 * that answers, yes or no, ends it. Sending identical bytes to several nodes is harmless: the chain takes a signature
 * once.
 */
async function broadcastAcross(bytes: Uint8Array): Promise<BroadcastAnswer> {
  const sent = await withDevnet("trade", async (connection) => {
    const answer = await broadcast(connection, bytes);
    if (!answer.ok && answer.reason === "unanswered") throw new Unanswered();
    return answer;
  });
  return sent.ok ? sent.value : { ok: false, reason: "unanswered" };
}

/**
 * SEND AND SETTLE ONE PREDICT TRANSACTION. The build wrote one
 * PredictTrade row in state `built`, keyed by the sha256 of the transaction's message. From there:
 *
 *   built    -> pending  the FIRST send stores the fund wallet's signature (the transaction's id) with a conditional
 *                        update BEFORE the bytes leave; whoever wins that update is the first send
 *   pending  -> landed   a finalized read shows it on chain without error (booking reads it next and books it once)
 *   pending  -> failed   a finalized read shows it failed on chain, or the chain has finalized past its last valid
 *                        height and does not know it. NOTHING ELSE marks a trade failed: not a node's refusal, not a
 *                        timeout
 *
 * The same signed bytes may come back any number of times (a double press, a retry, the ticket resuming after a
 * reload). Ed25519 is deterministic, so the fund wallet's co-signature, and with it the transaction id, is the same
 * every time; the row is found by its message, the bytes are broadcast again (harmless: the chain takes a signature
 * once).
 *
 * Once the signature is stored, EVERY send answers pending with it, whatever its node said, the first request's
 * included: a node's refusal is diagnostic evidence (`errorDetail`), never a verdict, because two requests with the
 * same bytes can be on the wire at once and their replies arrive in any order.
 * The only refusals a send gives are the ones decided BEFORE the signature is stored: bytes this server did not build
 * (or whose engine call is not the build row's kind and side), another wallet's bytes, no Devnet node to send through,
 * and a second pick or sell while the wallet's last one in the same market is still on its way (`in_flight`: a double
 * press must not become two picks; the
 * check and the store run under one lock per wallet and market, so two presses cannot both pass), and a pick past
 * everybody's rations on the fund wallet's SOL (rations.ts; `rate_limited` for one network's hour, `picks_paused`
 * for everybody's, `pick_limit` for the rent PNL pays), counted under one more lock from picks already sent.
 */

/**
 * A sent pick blocks the next one in the same market for this long, or until it settles. Its blockhash lives 150
 * blocks (about a minute); a slow Devnet stretches that, so the wait is three minutes.
 */
const IN_FLIGHT_MS = 180_000;

export type SendResult = { ok: true; signature: string; state: "pending" } | { ok: false; code: PredictErrorCode };

const REFUSAL_CODE: Record<RelayRefusal, PredictErrorCode> = {
  not_configured: "switched_off",
  not_a_transaction: "invalid_request",
  not_prepared_here: "not_prepared_here",
  wrong_fee_payer: "not_prepared_here",
  foreign_instruction: "not_prepared_here",
  not_signed: "not_signed",
};

export async function sendTrade(input: SendRequest): Promise<SendResult> {
  const checked = checkSigned(input.transaction, input.tag);
  if (!checked.ok) return { ok: false, code: REFUSAL_CODE[checked.reason] };
  const { messageHash, wallet, calls } = checked.value;

  const row = await db().predictTrade.findUnique({
    where: { messageHash },
    select: { id: true, wallet: true, state: true, signature: true, kind: true, side: true, marketId: true, networkHash: true, rentLamports: true },
  });
  // The tag proves this server compiled the bytes; the row proves the build was recorded. Both or nothing.
  if (row === null) return { ok: false, code: "not_prepared_here" };
  if (row.wallet !== wallet) return { ok: false, code: "wrong_wallet" };
  // And the bytes do what the row says: exactly one engine call, of the row's kind, on the row's side (a claim names
  // none). A sell build never carries a buy, a switch between sides, or a second call.
  const call = calls.length === 1 ? calls[0]! : null;
  if (call === null || call.kind !== row.kind || (call.kind !== "claim" && call.side !== row.side)) {
    log("error", "predict.send", { event: "call_disagrees", trade: row.id, kind: row.kind, calls: calls.map((one) => `${one.kind}:${one.side ?? "-"}`) });
    return { ok: false, code: "not_prepared_here" };
  }

  const { signature, bytes } = coSign(checked.value);
  if (row.signature !== null && row.signature !== signature) {
    // Same message, another co-signature: the fund key changed under a live trade. Never send it.
    log("error", "predict.send", { event: "cosignature_mismatch", trade: row.id });
    return { ok: false, code: "not_prepared_here" };
  }
  // A trade already settled either way answers with its signature; the status call says which.
  if (row.state !== "built" && row.state !== "pending") return { ok: true, signature, state: "pending" };

  // The wall first: a request with no Devnet node behind it leaves a built trade built (nothing left this server, and
  // the same bytes can be sent again while their blockhash lives). A trade already pending stays pending: an earlier
  // send may have landed, and the status call settles it. The broadcast itself then walks every node in turn.
  const node = await devnetNode("trade");
  if (!node.ok) {
    log("warn", "predict.send", { event: "send_no_node", trade: row.id, reason: node.reason });
    if (row.state === "pending") return { ok: true, signature, state: "pending" };
    // A twin request with the same bytes may have stored the signature meanwhile: then it is pending, not refused.
    const again = await db().predictTrade.findUnique({ where: { id: row.id }, select: { signature: true } });
    if (again?.signature === signature) return { ok: true, signature, state: "pending" };
    return { ok: false, code: node.reason === "no_node" || node.reason === "node_unanswered" ? "refused_by_network" : "not_devnet" };
  }

  let first = false;
  if (row.state === "built") {
    const stored = await db().$transaction(async (tx) => {
      await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('pnl:predict:pick'), hashtext(${`${row.wallet}:${row.marketId}`}))::text AS locked`);
      const now = new Date();
      if (row.kind === "buy" || row.kind === "sell") {
        // A buy and a sell in the same market are one queue: a sell pressed while the pick it sells is on its way waits.
        const busy = await tx.predictTrade.count({
          where: { wallet: row.wallet, marketId: row.marketId, kind: { in: ["buy", "sell"] }, state: "pending", id: { not: row.id }, sentAt: { gt: new Date(now.getTime() - IN_FLIGHT_MS) } },
        });
        if (busy > 0) return "busy" as const;
        // Everybody's rations, bindingly: one lock over every pick's send (always taken after the pick's own lock, so
        // two sends never wait on each other in opposite order), then the counts of picks SENT (buys and sells: PNL pays
        // each one's fee). A built pick nobody sends never counts here. Claims are never
        // counted: a winner can always collect.
        await tx.$queryRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext('pnl:predict:send'))::text AS locked`);
        const picks = await picksSentCounts(tx, row.networkHash, now);
        if (picks.network >= SEND_RATIONS.perNetworkHour) return "network_limit" as const;
        if (picks.lastHour >= SEND_RATIONS.perHour || picks.lastDay >= SEND_RATIONS.perDay) return "paused" as const;
        if ((row.rentLamports ?? 0n) > 0n) {
          const rent = await rentSentCounts(tx, now);
          if (rent.lastHour >= RENT_RATIONS.perHour || rent.lastDay >= RENT_RATIONS.perDay) return "rent_limit" as const;
        }
      }
      const won = await tx.predictTrade.updateMany({ where: { id: row.id, state: "built", signature: null }, data: { state: "pending", signature, sentAt: now } });
      return won.count === 1 ? ("won" as const) : ("lost" as const);
    });
    if (stored === "busy") return { ok: false, code: "in_flight" };
    if (stored === "network_limit" || stored === "paused" || stored === "rent_limit") {
      log("warn", "predict.send", { event: "send_ration", trade: row.id, which: stored });
      return { ok: false, code: stored === "network_limit" ? "rate_limited" : stored === "paused" ? "picks_paused" : "pick_limit" };
    }
    first = stored === "won";
    if (!first) {
      // Another request with the same bytes stored it first: this one is a retry.
      const now = await db().predictTrade.findUnique({ where: { id: row.id }, select: { signature: true } });
      if (now?.signature !== signature) return { ok: false, code: "not_prepared_here" };
    }
  }

  const answer = await broadcastAcross(bytes);
  log("info", "predict.send", { event: "send_broadcast", trade: row.id, first, answer: answer.ok ? (answer.already ? "already" : "ok") : answer.reason });
  if (!answer.ok && answer.reason !== "unanswered") {
    // Kept as diagnostic evidence only. Even the FIRST request's refusal is no verdict: while it waited for its node,
    // a second request with the same bytes may have submitted them, and that copy can finalize. The status call
    // decides, from a finalized read.
    await db().predictTrade.updateMany({ where: { id: row.id, signature, state: "pending" }, data: { errorDetail: answer.detail ?? answer.reason } });
  }
  return { ok: true, signature, state: "pending" };
}

/**
 * Move one pending trade by what the chain says (readSignature). Booking a landed trade is a separate, once-only step
 * on the finalized transaction's own balances.
 */
export async function settlePending(signature: string): Promise<{ state: "built" | "pending" | "landed" | "booked" | "failed"; kind: string } | null> {
  const row = await db().predictTrade.findUnique({ where: { signature }, select: { id: true, state: true, kind: true, lastValidBlockHeight: true } });
  if (row === null) return null;
  if (row.state !== "pending") return { state: row.state as "built" | "landed" | "booked" | "failed", kind: row.kind };
  // Every walled node in turn until one answers (a primary that times out never pins the status on itself).
  const read = await withDevnet("trade", (connection) => readSignature(connection, signature, row.lastValidBlockHeight === null ? null : Number(row.lastValidBlockHeight)));
  if (!read.ok) return { state: "pending", kind: row.kind };
  const verdict: ChainVerdict = read.value;
  if (verdict.state === "pending") return { state: "pending", kind: row.kind };
  if (verdict.state === "landed") {
    await db().predictTrade.updateMany({ where: { id: row.id, state: "pending" }, data: { state: "landed", slot: BigInt(verdict.slot), errorDetail: null } });
    return { state: "landed", kind: row.kind };
  }
  const detail = verdict.state === "expired" ? "expired: never landed" : `failed on chain: ${verdict.detail}`;
  await db().predictTrade.updateMany({ where: { id: row.id, state: "pending" }, data: { state: "failed", errorDetail: detail, ...(verdict.state === "failed_on_chain" ? { slot: BigInt(verdict.slot) } : {}) } });
  log("info", "predict.send", { event: "trade_failed", trade: row.id, why: verdict.state });
  return { state: "failed", kind: row.kind };
}
