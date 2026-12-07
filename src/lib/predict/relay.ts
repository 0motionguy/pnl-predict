import "server-only";

import { createHash, createHmac } from "node:crypto";

import { PublicKey, VersionedTransaction, type Connection } from "@solana/web3.js";
import bs58 from "bs58";
import nacl from "tweetnacl";

import { macsEqual } from "@/lib/cookie";
import { env as appEnv } from "@/lib/env";
import { log } from "@/lib/observability/log";

import { PREDICT_PROGRAM_ID } from "@/lib/predict/contract";

import { ALLOWED_PROGRAMS, COMPUTE_BUDGET_PROGRAM_ID, engineCallOf, TOKEN_ACCOUNT_PROGRAM_ID } from "./engine";
import { predictEnv } from "./port/env";
import { predictKey } from "./port/keys";

/**
 * THE PREDICT RELAY: bytes tagged by this server before they are sent. The same sign-then-relay as the app's swap
 * ticket and Player Pass, with one difference measured in stage 0: nobody can get free Devnet
 * SOL today, so PNL's FUND wallet is the fee payer of every Predict transaction it builds.
 *
 *   build   the server compiles ONE v0 transaction (fee payer = the fund wallet) and hands out a tag: an HMAC over the
 *           transaction's MESSAGE under the feature's own secret. The message holds the wallet, the market, the side,
 *           the amount, the minimum out and the blockhash, so the tag covers all of them, and it dies with the
 *           blockhash (about a minute): an old tag can never send.
 *   sign    the visitor's wallet signs the bytes as they are. Signing never touches the message, so an honest wallet
 *           keeps the tag alive and any change kills it.
 *   send    the server checks, in order, BEFORE the fund wallet signs anything: one canonical transaction; this
 *           server's tag over its message; the fund wallet as fee payer; every instruction calling only the compute
 *           budget, the token-account program or the engine; and what each may do with the fund wallet (below); every
 *           engine call a buy, a sell or a claim (never a switch between sides, never another engine instruction),
 *           handed back so send.ts matches it to the build row's kind and side; every other required signature present
 *           and valid. Only
 *           then does the fund wallet add its signature (which is the transaction's id), and the caller stores that
 *           id as pending BEFORE the bytes are broadcast.
 *
 * Its own secret: `PNL_PREDICT_RELAY_SECRET`, 32 characters or more, refused when it equals the app's session secret
 * (every web process holds that one). With none usable, nothing is built or sent; reads and the worker's booking go on.
 */
const VERSION = "predict1";
const MIN_SECRET = 32;
const MAX_BASE64 = 1_644;
let saidUnusable: string | null = null;

function secretOf(): string | null {
  const secret = predictEnv().relaySecret;
  if (secret === null) return null;
  const why = secret.length < MIN_SECRET ? "too_short" : secret === appEnv.sessionSecret() ? "equals_session_secret" : null;
  if (why === null) return secret;
  if (saidUnusable !== why) log("error", "predict.relay", { event: "relay_secret_unusable", reason: why });
  saidUnusable = why;
  return null;
}

/** Whether this process can build and send at all: a usable secret and a loadable fund wallet. Asked before any work. */
export const predictRelayConfigured = (): boolean => secretOf() !== null && predictKey("fund") !== null;

const keyOf = (secret: string): Buffer => createHmac("sha256", secret).update("predict-relay").digest();

export const messageHashOf = (message: Uint8Array): string => createHash("sha256").update(message).digest("hex");

function tagOf(secret: string, message: Uint8Array): string {
  const digest = createHash("sha256").update(message).digest("base64url");
  return createHmac("sha256", keyOf(secret)).update(`${VERSION}.${digest}`).digest("base64url");
}

/** The tag for a transaction this server just compiled, or null when no usable secret is set. */
export function predictTag(transaction: VersionedTransaction): string | null {
  const secret = secretOf();
  return secret === null ? null : tagOf(secret, transaction.message.serialize());
}

export function decodeTransaction(base64: string): VersionedTransaction | null {
  if (base64.length === 0 || base64.length > MAX_BASE64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  try {
    const bytes = Buffer.from(base64, "base64");
    if (bytes.length > 1_232 || bytes.toString("base64") !== base64) return null;
    const transaction = VersionedTransaction.deserialize(bytes);
    return Buffer.from(transaction.serialize()).toString("base64") === base64 ? transaction : null;
  } catch {
    return null;
  }
}

export type RelayRefusal = "not_configured" | "not_a_transaction" | "not_prepared_here" | "wrong_fee_payer" | "foreign_instruction" | "not_signed";

/** One engine call of a checked transaction: what it does and to which side (engine.ts engineCallOf). */
export type EngineCall = NonNullable<ReturnType<typeof engineCallOf>>;

export interface CheckedTransaction {
  transaction: VersionedTransaction;
  /** sha256 of the message, hex: the build row's key. */
  messageHash: string;
  /** The visitor's wallet: the one required signer that is not the fund wallet. */
  wallet: string;
  /** Its engine calls, in order. */
  calls: EngineCall[];
}

/**
 * Everything checked BEFORE the fund wallet signs (see the module note). Pure apart from the secret and the fund
 * key: no node is asked here.
 */
export function checkSigned(signedBase64: string, tag: string): { ok: true; value: CheckedTransaction } | { ok: false; reason: RelayRefusal } {
  const secret = secretOf();
  const fund = predictKey("fund");
  if (secret === null || fund === null) return { ok: false, reason: "not_configured" };
  const transaction = decodeTransaction(signedBase64);
  if (transaction === null) return { ok: false, reason: "not_a_transaction" };
  const message = transaction.message.serialize();
  if (!/^[A-Za-z0-9_-]{43}$/.test(tag) || !macsEqual(tagOf(secret, message), tag)) {
    log("warn", "predict.relay", { event: "relay_refused", reason: "not_prepared_here" });
    return { ok: false, reason: "not_prepared_here" };
  }
  const keys = transaction.message.staticAccountKeys;
  if (!keys[0]?.equals(fund.publicKey)) return { ok: false, reason: "wrong_fee_payer" };
  if (transaction.message.addressTableLookups.length > 0) return { ok: false, reason: "foreign_instruction" };
  const calls: EngineCall[] = [];
  for (const instruction of transaction.message.compiledInstructions) {
    const program = keys[instruction.programIdIndex]?.toBase58();
    if (program === undefined || !ALLOWED_PROGRAMS.includes(program)) return { ok: false, reason: "foreign_instruction" };
    if (!fundWalletSafe(program, instruction)) {
      log("warn", "predict.relay", { event: "relay_refused", reason: "fund_wallet_misused" });
      return { ok: false, reason: "foreign_instruction" };
    }
    if (program === PREDICT_PROGRAM_ID) {
      const call = engineCallOf(instruction.data);
      if (call === null) {
        log("warn", "predict.relay", { event: "relay_refused", reason: "engine_call_not_allowed" });
        return { ok: false, reason: "foreign_instruction" };
      }
      calls.push(call);
    }
  }
  const required = transaction.message.header.numRequiredSignatures;
  // Exactly two signers: the fund wallet (index 0) and the visitor's wallet. Never the fund wallet twice.
  if (required !== 2 || keys[1] === undefined || keys[1].equals(fund.publicKey)) return { ok: false, reason: "not_signed" };
  const visitorSignature = transaction.signatures[1];
  if (visitorSignature === undefined || !nacl.sign.detached.verify(message, visitorSignature, keys[1].toBytes())) return { ok: false, reason: "not_signed" };
  return { ok: true, value: { transaction, messageHash: messageHashOf(message), wallet: keys[1].toBase58(), calls } };
}

/**
 * What a tagged transaction may do with the fund wallet (index 0, the fee payer), so its signature buys a fee and an
 * account's rent and nothing else, even if a tag were forged:
 *   compute budget  only SetComputeUnitLimit (a unit PRICE would spend the fund wallet's SOL), naming no account
 *   token accounts  only the idempotent create (data [1]), the fund wallet at most as its payer (the first account)
 *   the engine      never names the fund wallet at all
 */
function fundWalletSafe(program: string, instruction: { accountKeyIndexes: number[]; data: Uint8Array }): boolean {
  const { accountKeyIndexes: accounts, data } = instruction;
  if (program === COMPUTE_BUDGET_PROGRAM_ID) return accounts.length === 0 && data.length === 5 && data[0] === 2;
  if (program === TOKEN_ACCOUNT_PROGRAM_ID) return data.length === 1 && data[0] === 1 && !accounts.slice(1).includes(0);
  return !accounts.includes(0);
}

/** The fund wallet's signature, added last; it is the transaction's id. Only for a transaction `checkSigned` passed. */
export function coSign(checked: CheckedTransaction): { signature: string; bytes: Uint8Array } {
  const fund = predictKey("fund");
  if (fund === null) throw new Error("predict relay: no fund wallet");
  checked.transaction.sign([fund]);
  const first = checked.transaction.signatures[0];
  if (first === undefined) throw new Error("predict relay: no fee payer signature");
  return { signature: bs58.encode(first), bytes: checked.transaction.serialize() };
}

/**
 * What one broadcast of signed bytes got back from the node.
 *   ok          the node took them, or (`already`) answered that the chain already holds this signature: an earlier
 *               send landed. Never a refusal.
 *   refused     the node's own simulation said no. Another copy of the same bytes (an earlier send, or a second
 *               request on the wire at the same moment) may still land, so this is diagnostic evidence only.
 *   expired     the node no longer knows the blockhash. Same caution as `refused`.
 *   unanswered  no answer (timeout, 429, 5xx): the bytes may still land.
 * Nothing here ever decides that a trade failed: only a finalized chain read does (readSignature). The send call
 * answers pending for all four once the signature is stored (send.ts).
 */
export type BroadcastAnswer = { ok: true; already: boolean } | { ok: false; reason: "refused" | "expired" | "unanswered"; detail?: string };

const ALREADY_PROCESSED = /already been processed|AlreadyProcessed/i;
const BLOCKHASH_GONE = /Blockhash not found|BlockhashNotFound|block height exceeded/i;
const SIMULATION_REFUSED = /simulation failed|Transaction simulation|custom program error|insufficient|InstructionError/i;

/** A node's error text, sorted. Pure, so every wording a node uses is pinned by a test. */
export function classifyBroadcastError(text: string): BroadcastAnswer {
  if (ALREADY_PROCESSED.test(text)) return { ok: true, already: true };
  if (BLOCKHASH_GONE.test(text)) return { ok: false, reason: "expired", detail: text.slice(0, 300) };
  if (SIMULATION_REFUSED.test(text)) return { ok: false, reason: "refused", detail: text.slice(0, 300) };
  return { ok: false, reason: "unanswered" };
}

/**
 * Broadcast signed bytes. Sending the same bytes twice is harmless: the chain takes a signature once, and the second
 * answer is `already` once the first has landed.
 */
export async function broadcast(connection: Connection, bytes: Uint8Array): Promise<BroadcastAnswer> {
  try {
    await connection.sendRawTransaction(bytes, { skipPreflight: false, preflightCommitment: "confirmed", maxRetries: 3 });
    return { ok: true, already: false };
  } catch (error) {
    return classifyBroadcastError(error instanceof Error ? `${error.message} ${String((error as { transactionMessage?: unknown }).transactionMessage ?? "")}` : String(error));
  }
}

/**
 * The chain's word on a stored signature, read the only safe way round: the FINALIZED root first, then the
 * signature's status with history searched. A transaction can only land in a block at or below its blockhash's last
 * valid height, so once the finalized height has passed it, a signature the chain does not know never will be, provided
 * the status answer comes from a view at or past that root.
 *   landed           finalized without error
 *   failed_on_chain  finalized with an error (the network fee was spent; no position)
 *   expired          unknown to the chain and past its last valid height: never landed
 *   pending          anything else; ask again
 */
export type ChainVerdict =
  | { state: "landed"; slot: number }
  | { state: "failed_on_chain"; slot: number; detail: string }
  | { state: "expired" }
  | { state: "pending" };

export async function readSignature(connection: Connection, signature: string, lastValidBlockHeight: number | null): Promise<ChainVerdict> {
  // The finalized root (slot and height in one answer) FIRST, then the status. A "not found" is believed only from a
  // status view at or past that root (the same never-landed proof the app's Player Pass uses): a node answering from a
  // stale or lagging view cannot expire a trade that landed.
  const root = await connection.getEpochInfo("finalized");
  const { context, value } = await connection.getSignatureStatuses([signature], { searchTransactionHistory: true });
  const status = value[0] ?? null;
  if (status !== null) {
    if (status.confirmationStatus !== "finalized") return { state: "pending" };
    return status.err === null ? { state: "landed", slot: status.slot } : { state: "failed_on_chain", slot: status.slot, detail: JSON.stringify(status.err).slice(0, 300) };
  }
  const pastHeight = lastValidBlockHeight !== null && typeof root.blockHeight === "number" && root.blockHeight > lastValidBlockHeight;
  if (pastHeight && context.slot >= root.absoluteSlot) return { state: "expired" };
  return { state: "pending" };
}

/** The wallet's public key from text, or null. */
export function walletKey(text: string): PublicKey | null {
  try {
    const key = new PublicKey(text);
    return PublicKey.isOnCurve(key.toBytes()) ? key : null;
  } catch {
    return null;
  }
}
