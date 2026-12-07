import "server-only";

import { Connection, PublicKey } from "@solana/web3.js";

import { log } from "@/lib/observability/log";
import { DEVNET_GENESIS_HASH, MAINNET_GENESIS_HASH, MAINNET_USDC_MINT, PREDICT_NETWORK, TEST_USDC_MINT } from "@/lib/predict/contract";

import { predictEnv } from "./port/env";

/**
 * THE DEVNET WALL. The first check in every money function.
 *
 * The engine's program id is the same on Devnet and mainnet, so a wrong node URL is all it would take to open a
 * real market or move real dollars. This module is the only way Predict gets a node, and it hands one out only when:
 *
 *   1. the process carries PNL_PREDICT_ENABLED=1 and PNL_PREDICT_CHAIN is the literal `solana:devnet` (no default);
 *   2. the node answered `getGenesisHash` with Devnet's hash, a code constant (checked once per URL per process; a
 *      mainnet answer is logged loudly and that URL is never asked again by this process);
 *
 * and every market's collateral must be the engine team's Devnet test dollar (`assertTestCollateral`), never USDC.
 */

export type WallRefusal = "process_off" | "not_devnet" | "no_node" | "wrong_genesis" | "node_unanswered";
export type WallAnswer = { ok: true; connection: Connection; url: string } | { ok: false; reason: WallRefusal };

const NODE_TIMEOUT_MS = 8_000;
/** A URL's genesis verdict for this process: true (Devnet), false (refused for good). */
const verdicts = new Map<string, boolean>();

const timeoutFetch: typeof fetch = (input, init) => fetch(input, { ...init, signal: AbortSignal.timeout(NODE_TIMEOUT_MS) });

export const connectionFor = (url: string): Connection => new Connection(url, { commitment: "confirmed", fetch: timeoutFetch, disableRetryOnRateLimit: true });

/** Never the URL itself in a log line (a stored key may ride in its query): only its host. */
const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return "unparsable";
  }
};

async function genesisOk(url: string): Promise<boolean | null> {
  const known = verdicts.get(url);
  if (known !== undefined) return known;
  let hash: string;
  try {
    hash = await connectionFor(url).getGenesisHash();
  } catch {
    return null; // unanswered: asked again next time
  }
  const ok = hash === DEVNET_GENESIS_HASH;
  verdicts.set(url, ok);
  if (!ok) log("error", "predict.wall", { event: "wrong_genesis", host: hostOf(url), mainnet: hash === MAINNET_GENESIS_HASH });
  return ok;
}

/**
 * The genesis hash this process saw the node behind `connection` answer, or null when the wall never passed that node (a
 * connection made outside it). Every build stamps its answer with it (contract.ts `BuildAnswer.genesisHash`), and the ticket
 * signs only bytes stamped with Devnet's (the wallet signs nothing the server did not build on a node that answered
 * Devnet's genesis hash).
 */
export function walledGenesis(connection: Connection): string | null {
  return verdicts.get(connection.rpcEndpoint) === true ? DEVNET_GENESIS_HASH : null;
}

function processRefusal(): WallRefusal | null {
  const env = predictEnv();
  if (!env.enabled) return "process_off";
  if (env.chain !== PREDICT_NETWORK) return "not_devnet";
  return null;
}

/**
 * The URLs for a purpose: `trade` (anonymous trade calls, reads) or `operator` (create, resolve, payouts, the
 * worker's own sends; its own node when one is set, so a busy ticket never starves a settle).
 */
function urlsFor(purpose: "trade" | "operator"): string[] {
  const env = predictEnv();
  if (purpose === "operator" && env.operatorRpcUrl !== null) return [env.operatorRpcUrl, ...env.rpcUrls.filter((url) => url !== env.operatorRpcUrl)];
  return env.rpcUrls;
}

/** One Devnet node behind the wall, the first that answers with Devnet's genesis hash. */
export async function devnetNode(purpose: "trade" | "operator"): Promise<WallAnswer> {
  const refusal = processRefusal();
  if (refusal !== null) return { ok: false, reason: refusal };
  const urls = urlsFor(purpose);
  if (urls.length === 0) return { ok: false, reason: "no_node" };
  let unanswered = false;
  for (const url of urls) {
    const ok = await genesisOk(url);
    if (ok === true) return { ok: true, connection: connectionFor(url), url };
    if (ok === null) unanswered = true;
  }
  return { ok: false, reason: unanswered ? "node_unanswered" : "wrong_genesis" };
}

/**
 * Run `call` against the walled nodes in order, moving to the next on a thrown error (a timeout, a 429, a node
 * error). Only for calls that are safe to repeat: reads, and sending the SAME signed bytes (the chain takes a
 * signature once).
 */
export async function withDevnet<T>(purpose: "trade" | "operator", call: (connection: Connection) => Promise<T>): Promise<{ ok: true; value: T } | { ok: false; reason: WallRefusal; error?: unknown }> {
  const refusal = processRefusal();
  if (refusal !== null) return { ok: false, reason: refusal };
  const urls = urlsFor(purpose);
  if (urls.length === 0) return { ok: false, reason: "no_node" };
  let last: unknown;
  let wrong = 0;
  for (const url of urls) {
    const ok = await genesisOk(url);
    if (ok === false) {
      wrong += 1;
      continue;
    }
    if (ok === null) continue;
    try {
      return { ok: true, value: await call(connectionFor(url)) };
    } catch (error) {
      last = error;
    }
  }
  return { ok: false, reason: wrong === urls.length ? "wrong_genesis" : "node_unanswered", error: last };
}

/** The collateral of every Predict market: the Devnet test dollar, never USDC. Throws otherwise. */
export function assertTestCollateral(mint: PublicKey | string): void {
  const text = typeof mint === "string" ? mint : mint.toBase58();
  if (text === MAINNET_USDC_MINT || text !== TEST_USDC_MINT) throw new Error("predict wall: collateral is not the Devnet test dollar");
}

/** Tests only. */
export function forgetWallVerdicts(): void {
  verdicts.clear();
}
