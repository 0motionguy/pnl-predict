"use client";

import {
  DEVNET_GENESIS_HASH,
  PREDICT_ERRORS,
  PREDICT_NETWORK,
  microOf,
  type BuildAnswer,
  type FundAnswer,
  type PredictErrorCode,
  type PredictPosition,
  type PositionsAnswer,
  type PredictSellQuote,
  type PredictSide,
  type SendAnswer,
  type StatusAnswer,
  type WalletKind,
} from "@/lib/predict/contract";
import { connectSigner, reconnectSigner, SIGN_TIMEOUT_MS, withTimeout, type ConnectedSigner } from "@/components/wallet/signer";
import { getTurnstileToken } from "@/lib/turnstile";

/**
 * THE TICKET'S MONEY PATH, BROWSER SIDE (trading needs no sign-in). The server builds
 * one unsigned transaction and tags it; the wallet signs it as it is, in the browser; the server checks the tag and the
 * signature, adds PNL's signature as the fee payer and sends it, storing the signature first; the ticket then asks for the
 * status until the chain's finalized answer books the pick, and picks the watch up again after a reload. A sell (shares back
 * to the market while picks are open) and a claim go the same way. No key ever leaves the browser, and nothing here can move
 * anything but Devnet test funds: the server's Devnet wall refuses the rest.
 *
 * THE SIGNED BYTES ARE KEPT BEFORE THEY ARE SENT. A send whose answer is lost (a dropped
 * connection, a gateway timeout while the server walks its nodes, a reload) may still have been stored and broadcast. So the
 * signed bytes are kept per market before the send, and a send that ends without a Predict refusal sends THE SAME BYTES again:
 * the server finds the same row and answers with the same signature (Ed25519 is deterministic), so a retry can only recover
 * the pick, never make a second one. A stored signature always answers with its signature (`send.ts`), so any Predict
 * refusal proves these bytes were never stored and the kept entry can go; only `rate_limited` and `switched_off`, which the
 * door gives before the send is consulted, say nothing either way.
 *
 * THE DEMO WALLET: a key made in this browser and kept in its localStorage, so a
 * visitor can pick with no wallet of their own and no sign-in. It holds test funds only; losing it loses test funds only.
 *
 * THE VISITOR'S OWN WALLET, so the pick shows in the visitor's own wallet: a signed-in visitor whose session wallet is a
 * Solana address signs with that wallet (an X sign-in's is the Privy wallet), resolved the way the app's pass window
 * resolves its signer (pass-sign.ts `passWalletSigner`), each signature under the app's sign timeout. It signs the same
 * server-built Devnet bytes the demo wallet signs; the server's Devnet wall is the guard either way.
 */

/** A wallet the ticket can sign with: the demo wallet, or a connected wallet's signer (`ConnectedSigner`). */
export interface TradeWallet {
  address: string;
  kind: WalletKind;
  /** Signs the transaction's bytes as they are and answers the signed bytes. */
  sign: (transaction: Uint8Array) => Promise<Uint8Array>;
}

/** Where on the path a refusal came from: the words differ (a fund call that did not answer is not a pick on its way). */
export type PickStage = "build" | "fund" | "send";

/** A refusal with its Predict code (`error.predict` on the route's answer), `declined` when the wallet would not sign,
 *  `stopped` when the person left before anything was sent, `no_wallet` when the wallet the visitor signed in with is not
 *  the one this browser could connect, or `unknown` where no code came back. */
export class PredictRefusal extends Error {
  constructor(
    readonly code: PredictErrorCode | "unknown" | "declined" | "stopped" | "no_wallet",
    readonly stage: PickStage = "build",
  ) {
    super(code);
  }
}

/** A Predict code the contract words: own keys only (`"toString"` is not one). */
export const isPredictCode = (code: unknown): code is PredictErrorCode => typeof code === "string" && Object.prototype.hasOwnProperty.call(PREDICT_ERRORS, code);

/** The sentence the ticket shows for a refusal (the contract's own words, worded by stage where the contract's would mislead). */
export function refusalWords(error: unknown): string {
  if (error instanceof PredictRefusal) {
    if (error.code === "declined") return "The wallet did not sign. Nothing was sent.";
    if (error.code === "stopped") return "Stopped before anything was sent.";
    if (error.code === "no_wallet") return "Connect the wallet you signed in with, or use the demo wallet. Nothing was sent.";
    if (error.stage === "fund") {
      if (error.code === "unanswered" || error.code === "unknown") return "Test funds have not arrived yet. Nothing was sent; try again in a minute.";
      // Rationed per wallet an hour, and per caller and per network a day (fund.ts): true of all three.
      if (error.code === "rate_limited") return "You've had your test funds for now. Nothing was sent; try again later.";
    }
    if (error.code !== "unknown") return PREDICT_ERRORS[error.code];
    // Past the signature no answer is no proof: the pick may be on its way.
    if (error.stage === "send") return "The network did not answer, so the pick may be on its way. This page checks before anything else is sent.";
  }
  return "Something went wrong before the pick was sent. Nothing was taken.";
}

/** Test dollars as the contract's micro-unit text, the one conversion the quote and the build both use: 25 -> "25000000".
 *  Null for an amount the contract cannot carry (a float like 0.1 + 0.2). */
export function microText(amount: number): string | null {
  const micro = Number.isFinite(amount) && amount > 0 ? microOf(String(amount)) : null;
  return micro === null ? null : micro.toString();
}

const DEMO_KEY = "pnl.predict.demo.v1";
const PENDING_KEY = "pnl.predict.pending.v1";

export const toBase64 = (bytes: Uint8Array): string => {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
};
export const fromBase64 = (text: string): Uint8Array => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/**
 * The demo wallet: this browser's key, made on first use and kept in localStorage. A key already kept is never overwritten
 * (two tabs on first use: the first key written wins, and both tabs use it). A kept value that is not a key is moved aside,
 * never deleted, and `setAside` says so. Answers null where storage is shut.
 */
export async function demoWallet({ make = true }: { make?: boolean } = {}): Promise<(TradeWallet & { setAside: boolean }) | null> {
  if (typeof window === "undefined") return null;
  const { Keypair, VersionedTransaction } = await import("@solana/web3.js");
  const readKey = (text: string | null) => {
    if (text === null) return null;
    try {
      const bytes = fromBase64(text);
      return bytes.length === 64 ? Keypair.fromSecretKey(bytes) : null;
    } catch {
      return null;
    }
  };
  let setAside = false;
  let kp;
  try {
    const kept = window.localStorage.getItem(DEMO_KEY);
    kp = readKey(kept);
    if (kp === null && kept !== null) {
      window.localStorage.setItem(`${DEMO_KEY}.unreadable.${Date.now()}`, kept);
      window.localStorage.removeItem(DEMO_KEY);
      setAside = true;
    }
    if (kp === null && !make) return null;
    if (kp === null) {
      if (window.localStorage.getItem(DEMO_KEY) === null) window.localStorage.setItem(DEMO_KEY, toBase64(Keypair.generate().secretKey));
      kp = readKey(window.localStorage.getItem(DEMO_KEY));
    }
  } catch {
    return null;
  }
  if (kp === null) return null;
  const pair = kp;
  return {
    address: pair.publicKey.toBase58(),
    kind: "demo",
    setAside,
    sign: async (bytes) => {
      const tx = VersionedTransaction.deserialize(bytes);
      tx.sign([pair]);
      return tx.serialize();
    },
  };
}

/** A Solana address as the contract reads one (`address` in contract.ts): an Ethereum session wallet is not one. */
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** The chain the wallet is told it signs for: Predict trades on Devnet only (Privy names it on its confirmation). */
const DEVNET = "solana:devnet" as const;

/** The visitor's own wallet the ticket can sign with: the signed-in session's wallet when it is a Solana address, else null
 *  (signed out, or signed in with a wallet that is not a Solana one). */
export function ownAddressOf({ signedIn, wallet }: { signedIn: boolean; wallet: string | null }): string | null {
  return signedIn && wallet !== null && SOLANA_ADDRESS.test(wallet) ? wallet : null;
}

/** Who signs: the visitor's own wallet when there is one and they did not switch to the demo wallet; the demo wallet else. */
export function signerKind(own: string | null, preferred: WalletKind | null): WalletKind {
  return own !== null && preferred !== "demo" ? "own" : "demo";
}

const SIGNER_KEY = "pnl.predict.signer.v1";
const signerListeners = new Set<() => void>();
/** The signer the visitor last switched to in this browser, or null when they never switched. */
export function preferredSigner(): WalletKind | null {
  try {
    const kept = window.localStorage.getItem(SIGNER_KEY);
    return kept === "demo" || kept === "own" ? kept : null;
  } catch {
    return null;
  }
}
/** The switch: kept in this browser, and every ticket on the page follows it. */
export function preferSigner(kind: WalletKind): void {
  try {
    window.localStorage.setItem(SIGNER_KEY, kind);
  } catch {
    // Storage shut: the switch still holds on this page, through the listeners.
  }
  for (const listener of signerListeners) listener();
}
export function subscribeSigner(listener: () => void): () => void {
  signerListeners.add(listener);
  return () => signerListeners.delete(listener);
}

/**
 * The wallet the session signed in with, connected the way the pass window connects it (pass-sign.ts `passWalletSigner`):
 * the remembered wallet among those this page detects (the Privy wallet of an X sign-in among them), silently where it can,
 * else with its prompt. Null when that wallet is not in this browser. Loaded at the press only: a visitor who never presses
 * with their own wallet never loads the wallet detector.
 */
export async function connectOwnSigner(): Promise<ConnectedSigner | null> {
  const [{ detectWallets }, { pickWallet, rememberedWallet }] = await Promise.all([import("@/components/wallet/detect"), import("@/components/wallet/remember")]);
  const candidate = pickWallet(detectWallets(), rememberedWallet());
  return (await reconnectSigner(candidate)) ?? (await connectSigner(candidate));
}

/**
 * The message a transaction's bytes carry, its signatures left out, or null for bytes that are not one transaction. The
 * wire format: the signature count (compact-u16), 64 bytes per signature, then the message, which is what is signed.
 */
export function messageOf(bytes: Uint8Array): Uint8Array | null {
  let count = 0;
  let size = 0;
  for (;;) {
    if (size >= 3 || size >= bytes.length) return null;
    const byte = bytes[size]!;
    count |= (byte & 0x7f) << (7 * size);
    size += 1;
    if ((byte & 0x80) === 0) break;
  }
  const start = size + count * 64;
  return count === 0 || start >= bytes.length ? null : bytes.subarray(start);
}
const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.length === b.length && a.every((byte, i) => byte === b[i]);

/**
 * A connected wallet as the ticket's `TradeWallet`: it must be the session's own address (a browser on another account of the
 * same extension signs nothing) and able to sign. Each signature is bound by the app's sign timeout (signer.ts
 * `SIGN_TIMEOUT_MS`: a wallet that never answers rejects, it is never awaited for ever), and the signed bytes must carry the
 * very message the server built: a wallet that changed the transaction (added an instruction, say) has its bytes refused
 * here, before they are kept or sent. The wallet never sends; the server's send does, after its own tag and Devnet checks.
 */
export function ownTradeWallet(address: string, signer: ConnectedSigner, { timeoutMs = SIGN_TIMEOUT_MS }: { timeoutMs?: number } = {}): TradeWallet {
  const sign = signer.signTransaction;
  if (signer.address !== address || sign === undefined) throw new PredictRefusal("no_wallet");
  return {
    address,
    kind: "own",
    sign: async (bytes) => {
      const signed = await withTimeout(sign(bytes, DEVNET), timeoutMs, "wallet_timeout");
      const built = messageOf(bytes);
      const back = messageOf(signed);
      if (built === null || back === null || !sameBytes(built, back)) throw new Error("transaction_changed");
      return signed;
    },
  };
}

/** The visitor's own wallet, connected at the press, as a `TradeWallet`; `no_wallet` when this browser cannot reach it. */
export async function ownWallet(address: string, { connect = connectOwnSigner, timeoutMs }: { connect?: () => Promise<ConnectedSigner | null>; timeoutMs?: number } = {}): Promise<TradeWallet> {
  let signer: ConnectedSigner | null;
  try {
    signer = await connect();
  } catch {
    throw new PredictRefusal("no_wallet");
  }
  if (signer === null) throw new PredictRefusal("no_wallet");
  return ownTradeWallet(address, signer, { timeoutMs });
}

type Path = "fund" | "quote" | "build" | "send" | "status" | "positions";

/** One trade call: POST, same origin, JSON; a refusal throws its Predict code. */
async function call<T>(path: Path, body: unknown, fetcher: typeof fetch): Promise<T> {
  let response: Response;
  try {
    response = await fetcher(`/api/v2/predict/${path}`, { method: "POST", headers: { "content-type": "application/json" }, credentials: "same-origin", body: JSON.stringify(body) });
  } catch {
    throw new PredictRefusal("unknown");
  }
  const answer = (await response.json().catch(() => null)) as (T & { error?: { predict?: string } }) | null;
  if (response.ok && answer !== null) return answer;
  const code = answer?.error?.predict;
  throw new PredictRefusal(isPredictCode(code) ? code : response.status === 429 ? "rate_limited" : "unknown");
}

/** Test funds for the wallet, behind the human check: the engine team's faucet first, PNL's fund wallet if it refuses. */
export async function fundWallet(wallet: TradeWallet, fetcher: typeof fetch = fetch): Promise<FundAnswer> {
  // No site key (local work): the server's development path takes any token; production verifies the widget's own, and
  // refuses this placeholder.
  const token = (await getTurnstileToken()) ?? "no-site-key";
  try {
    return await call<FundAnswer>("fund", { wallet: wallet.address, walletKind: wallet.kind, turnstile: token }, fetcher);
  } catch (error) {
    throw error instanceof PredictRefusal ? new PredictRefusal(error.code, "fund") : error;
  }
}

export type PickStep = "prepare" | "sign" | "sent" | "done";
export type PickOutcome =
  | { state: "booked"; signature: string; position: PredictPosition | null }
  | { state: "failed"; signature: string }
  | { state: "pending"; signature: string }
  /** The signed pick went out and no answer came back: it may be stored. Kept, and sent again as the same bytes. */
  | { state: "unconfirmed" };

/**
 * A pick, a sell or a claim on its way, kept per market. Before the send it holds the signed bytes and their tag
 * (`signature` null); once the server answers, the signature (the bytes are dropped). A reload sends kept bytes again or
 * watches the signature; it never builds a second one.
 */
export interface PendingPick {
  /** A pick, a sell or a claim (entries kept before claims existed are picks). */
  kind: "buy" | "sell" | "claim";
  signature: string | null;
  transaction: string | null;
  tag: string | null;
  side: PredictSide;
  /** Test dollars in for a pick; shares sold for a sell (in whole shares, as the ticket shows them); 0 for a claim. */
  amount: number;
  at: number;
  /** The wallet that signed it and its kind; null on an entry kept by an older build, which any wallet in this browser follows. */
  wallet: string | null;
  walletKind: WalletKind | null;
}

/** Who a kept trade belongs to: a wallet kind, and its address when the caller knows it (the demo wallet's needs a read). */
export type KeptSigner = { kind: WalletKind; address: string | null };
/** Which kept trade a caller means: one wallet's (`signer`), and a trade (a pick or a sell) or a claim (`kind`). */
export type KeptWhich = { signer?: KeptSigner; kind?: "trade" | "claim" };
/** A kept trade and the slot it is kept under. */
export type KeptPick = PendingPick & { slot: string };

/**
 * WHERE A KEPT TRADE LIVES: one slot per market AND wallet (kept per market alone, a pick kept by the demo wallet would
 * hold up the visitor's own wallet in that market until it was answered, and the other way round). An entry kept by an
 * older build sits under the bare market id and belongs to whichever wallet asks. Market ids hold no "|".
 */
const slotOf = (market: string, wallet: string): string => `${market}|${wallet}`;
const marketOfSlot = (slot: string): string => slot.split("|")[0]!;
/** The signer a kept trade belongs to, for following exactly that one; undefined for an entry kept by an older build. */
export const signerOf = (kept: PendingPick): KeptSigner | undefined => (kept.walletKind === null ? undefined : { kind: kept.walletKind, address: kept.wallet });
const keptBy = (kept: PendingPick, signer: KeptSigner): boolean =>
  kept.walletKind === null || (kept.walletKind === signer.kind && (signer.address === null || kept.wallet === signer.address));
const ofKind = (kept: PendingPick, kind: KeptWhich["kind"]): boolean => kind === undefined || (kind === "claim") === (kept.kind === "claim");

/** Bytes never answered are given up after this: their blockhash died long before, so unless they were stored they cannot
 *  land, and a stored pick has been settled by the server's worker and shows among the wallet's positions. */
const UNSENT_KEEP_MS = 30 * 60_000;

function pendingAll(): Record<string, PendingPick> {
  try {
    const kept = window.localStorage.getItem(PENDING_KEY);
    return kept === null ? {} : (JSON.parse(kept) as Record<string, PendingPick>);
  } catch {
    return {};
  }
}
function keepPending(slot: string, pick: PendingPick | null): void {
  try {
    const all = pendingAll();
    if (pick === null) delete all[slot];
    else all[slot] = pick;
    window.localStorage.setItem(PENDING_KEY, JSON.stringify(all));
  } catch {
    // Storage shut: the watch still runs in this page; it only cannot resume after a reload.
  }
}
const forgetPending = (slot: string): void => keepPending(slot, null);
/** A kept entry as this version reads it, or null (and the slot cleared) once its unsent bytes can no longer land. */
function readKept(slot: string, kept: unknown): KeptPick | null {
  if (kept === undefined || kept === null || typeof kept !== "object") return null;
  const one = kept as Partial<PendingPick>;
  const walletKind = one.walletKind === "demo" || one.walletKind === "own" ? one.walletKind : null;
  const pick: KeptPick = {
    slot, kind: one.kind === "claim" || one.kind === "sell" ? one.kind : "buy", signature: one.signature ?? null, transaction: one.transaction ?? null, tag: one.tag ?? null,
    side: one.side as PredictSide, amount: one.amount as number, at: one.at as number, wallet: walletKind === null ? null : (one.wallet ?? null), walletKind,
  };
  if (pick.signature === null && (pick.transaction === null || pick.tag === null || Date.now() - pick.at > UNSENT_KEEP_MS)) {
    forgetPending(slot);
    return null;
  }
  return pick;
}
/** The trade this browser keeps for a market (`which` narrows it to one wallet's, and to a trade or a claim), or null. */
export function pendingFor(market: string, { signer, kind }: KeptWhich = {}): KeptPick | null {
  if (typeof window === "undefined") return null;
  for (const [slot, kept] of Object.entries(pendingAll())) {
    if (marketOfSlot(slot) !== market) continue;
    const pick = readKept(slot, kept);
    if (pick !== null && ofKind(pick, kind) && (signer === undefined || keptBy(pick, signer))) return pick;
  }
  return null;
}

const wait = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    });
  });

/** Asks for a signature's status until the chain's finalized answer (booked or failed), or until `forMs` has passed. */
export async function watchPick(
  signature: string,
  { signal, everyMs = 2_000, forMs = 120_000, fetcher = fetch }: { signal?: AbortSignal; everyMs?: number; forMs?: number; fetcher?: typeof fetch } = {},
): Promise<StatusAnswer> {
  const until = Date.now() + forMs;
  for (;;) {
    try {
      const answer = await call<StatusAnswer>("status", { signature }, fetcher);
      // Only a real final state ends the watch; any other body (a proxy's 200, say) is not the pick's answer.
      if (answer.state === "booked" || answer.state === "failed") return answer;
    } catch (error) {
      // A refused status read is not the pick's answer: the pick stays pending and the watch goes on.
      if (!(error instanceof PredictRefusal)) throw error;
    }
    if (signal?.aborted === true || Date.now() + everyMs > until) return { state: "pending", kind: "buy", position: null };
    await wait(everyMs, signal);
  }
}

/** How often kept bytes are sent again in one go before the pick is left `unconfirmed` (the next follow round tries again). */
const SEND_TRIES = 4;

/**
 * Sends the kept bytes and keeps the signature the server answers. A send with no Predict code (no answer, a gateway's
 * 5xx) is sent again, the same bytes. A Predict refusal proves the bytes were never stored: the entry goes and the refusal
 * is thrown. `unsure` starts true when an earlier send of these bytes may have reached the server (a resumed entry): then
 * `rate_limited` or `switched_off` keep the entry for later. Answers null while still unanswered (the entry stays).
 */
async function sendKept(
  slot: string,
  kept: PendingPick & { transaction: string; tag: string },
  { signal, fetcher, everyMs, unsure }: { signal?: AbortSignal; fetcher: typeof fetch; everyMs: number; unsure: boolean },
): Promise<string | null> {
  let maybeStored = unsure;
  for (let attempt = 0; attempt < SEND_TRIES; attempt += 1) {
    try {
      const sent = await call<SendAnswer>("send", { transaction: kept.transaction, tag: kept.tag }, fetcher);
      keepPending(slot, { ...kept, signature: sent.signature, transaction: null, tag: null });
      return sent.signature;
    } catch (error) {
      const code = error instanceof PredictRefusal ? error.code : "unknown";
      if (code === "unknown") maybeStored = true;
      const saysNothing = code === "unknown" || code === "rate_limited" || code === "switched_off";
      if (!saysNothing || !maybeStored) {
        forgetPending(slot);
        throw new PredictRefusal(code, "send");
      }
      if (signal?.aborted === true) return null;
      await wait(everyMs * (attempt + 1), signal);
    }
  }
  return null;
}

/** Funds that land a moment after the faucet answers: the build is asked again a few times while the wallet still reads short. */
const FUND_RETRIES = 6;
const FUND_EVERY_MS = 3_000;

type PickTiming = { fetcher?: typeof fetch; fundEveryMs?: number; sendEveryMs?: number; watchEveryMs?: number; watchForMs?: number };

/**
 * One pick, start to finish: build (getting test funds first when the wallet needs them or has not passed the human check),
 * sign, keep the signed bytes, send, then watch for the finalized answer. `onStep` follows the four steps the ticket draws.
 * Leaving before the signature stops the pick (`stopped`); after it, the kept bytes carry on (they may be on the wire).
 * A pick sent and still unanswered answers `pending` or `unconfirmed`: it is kept, and `followPick` carries it on.
 */
export async function placePick(
  { market, side, amount, minOut, wallet, ref }: { market: string; side: PredictSide; amount: number; minOut: string; wallet: TradeWallet; ref?: string },
  { onStep, signal, fetcher = fetch, fundEveryMs = FUND_EVERY_MS, sendEveryMs = 2_000, watchEveryMs = 2_000, watchForMs = 120_000 }: { onStep?: (step: PickStep) => void; signal?: AbortSignal } & PickTiming = {},
): Promise<PickOutcome> {
  const micro = microText(amount);
  if (micro === null) throw new PredictRefusal("invalid_request");
  onStep?.("prepare");
  const request = { action: "buy" as const, market, side, amount: micro, minOut, wallet: wallet.address, walletKind: wallet.kind, ...(ref === undefined ? {} : { ref }) };
  let built: BuildAnswer | null = null;
  let funded = false;
  for (let attempt = 0; built === null; attempt += 1) {
    if (signal?.aborted === true) throw new PredictRefusal("stopped");
    try {
      built = await call<BuildAnswer>("build", request, fetcher);
    } catch (error) {
      const code = error instanceof PredictRefusal ? error.code : "unknown";
      if ((code === "check_needed" || code === "not_enough_funds") && !funded) {
        const answer = await fundWallet(wallet, fetcher);
        funded = true;
        // Already funded and still short: the pick is larger than what the wallet holds. Said as it is.
        if (answer.state === "already_funded" && code === "not_enough_funds") throw error;
        continue;
      }
      if (code === "not_enough_funds" && funded && attempt < FUND_RETRIES) {
        await wait(fundEveryMs, signal);
        continue;
      }
      throw error;
    }
  }
  return finish(market, built, wallet, { kind: "buy", side, amount }, { onStep, signal, fetcher, sendEveryMs, watchEveryMs, watchForMs });
}

/** Shares and test dollars as the contract carries them: whole micro-units, as text ("31000000" is 31 shares). */
const MICRO_TEXT = /^[1-9][0-9]{0,15}$/;

/**
 * What selling `shares` (micro-units, e.g. a position's `tokens`) of `side` would pay now: dollars out after the engine's
 * 2%, the price move, and `minOut`, the fewest dollars `placeSell` should accept (1% under the estimate).
 */
export async function quoteSell({ market, side, shares }: { market: string; side: PredictSide; shares: string }, fetcher: typeof fetch = fetch): Promise<PredictSellQuote> {
  if (!MICRO_TEXT.test(shares)) throw new PredictRefusal("invalid_request");
  return call<PredictSellQuote>("quote", { market, side, amount: shares, action: "sell" }, fetcher);
}

/**
 * One sell, start to finish, the way a pick goes: build (a wallet that picked in this market through PNL, selling no more
 * shares than it holds, at no less than `minOut` test dollars), sign, keep the signed bytes, send, watch for the finalized
 * answer. No test funds and no human check: the wallet already passed it to pick. `shares` and `minOut` are micro-units as
 * text (a position's `tokens`, a sell quote's `minOut`). Kept like a pick, so `resumePick` and `followPick` carry a sell
 * whose answer was lost to its end, with the same bytes.
 */
export async function placeSell(
  { market, side, shares, minOut, wallet }: { market: string; side: PredictSide; shares: string; minOut: string; wallet: TradeWallet },
  { onStep, signal, fetcher = fetch, ...timing }: { onStep?: (step: PickStep) => void; signal?: AbortSignal } & PickTiming = {},
): Promise<PickOutcome> {
  if (!MICRO_TEXT.test(shares) || !MICRO_TEXT.test(minOut)) throw new PredictRefusal("invalid_request");
  onStep?.("prepare");
  if (signal?.aborted === true) throw new PredictRefusal("stopped");
  const built = await call<BuildAnswer>("build", { action: "sell", market, side, amount: shares, minOut, wallet: wallet.address, walletKind: wallet.kind }, fetcher);
  return finish(market, built, wallet, { kind: "sell", side, amount: Number(shares) / 1_000_000 }, { onStep, signal, fetcher, ...timing });
}

/** Sign, keep, send, watch: the part a pick, a sell and a claim share. */
async function finish(
  market: string,
  built: BuildAnswer,
  wallet: TradeWallet,
  what: { kind: "buy" | "sell" | "claim"; side: PredictSide; amount: number },
  { onStep, signal, fetcher = fetch, sendEveryMs = 2_000, watchEveryMs = 2_000, watchForMs = 120_000 }: { onStep?: (step: PickStep) => void; signal?: AbortSignal } & PickTiming,
): Promise<PickOutcome> {
  if (signal?.aborted === true) throw new PredictRefusal("stopped");
  // Devnet's bytes only: a build answer that does not name Devnet and its genesis hash,
  // as the server's wall saw the node answer it, is never put in front of a wallet.
  if (built.network !== PREDICT_NETWORK || built.genesisHash !== DEVNET_GENESIS_HASH) throw new PredictRefusal("not_devnet");
  onStep?.("sign");
  let signed: Uint8Array;
  try {
    signed = await wallet.sign(fromBase64(built.transaction));
  } catch {
    throw new PredictRefusal("declined");
  }
  // The signed bytes are the pick from here on: kept BEFORE the send, so a lost answer or a reload sends them again.
  const slot = slotOf(market, wallet.address);
  const kept = { ...what, signature: null, transaction: toBase64(signed), tag: built.tag, at: Date.now(), wallet: wallet.address, walletKind: wallet.kind };
  keepPending(slot, kept);
  const signature = await sendKept(slot, kept, { signal, fetcher, everyMs: sendEveryMs, unsure: false });
  onStep?.("sent");
  if (signature === null) return { state: "unconfirmed" };
  return settle(slot, signature, { signal, fetcher, watchEveryMs, watchForMs }, onStep);
}

/**
 * A claim on a settled market: the server builds the claim for the winning side (fee paid by PNL), the
 * wallet signs it, and it goes the same way as a pick: kept before the send, the same bytes again on a lost answer, the
 * status until the finalized answer.
 */
export async function claimWinnings(
  { market, wallet }: { market: string; wallet: TradeWallet },
  { onStep, signal, fetcher = fetch, ...timing }: { onStep?: (step: PickStep) => void; signal?: AbortSignal } & PickTiming = {},
): Promise<PickOutcome> {
  onStep?.("prepare");
  if (signal?.aborted === true) throw new PredictRefusal("stopped");
  const built = await call<BuildAnswer>("build", { action: "claim", market, wallet: wallet.address, walletKind: wallet.kind }, fetcher);
  return finish(market, built, wallet, { kind: "claim", side: "yes", amount: 0 }, { onStep, signal, fetcher, ...timing });
}

/** What a wallet holds across Predict markets (stored trades reconciled with its balances on the chain). */
export async function walletPositions(wallet: string, fetcher: typeof fetch = fetch): Promise<PredictPosition[]> {
  return (await call<PositionsAnswer>("positions", { wallet }, fetcher)).positions;
}

async function settle(slot: string, signature: string, { signal, fetcher = fetch, watchEveryMs = 2_000, watchForMs = 120_000 }: { signal?: AbortSignal } & PickTiming, onStep?: (step: PickStep) => void): Promise<PickOutcome> {
  const answer = await watchPick(signature, { signal, fetcher, everyMs: watchEveryMs, forMs: watchForMs });
  if (answer.state === "pending") return { state: "pending", signature };
  forgetPending(slot);
  if (answer.state === "failed") return { state: "failed", signature };
  onStep?.("done");
  return { state: "booked", signature, position: answer.position };
}

/** One round on a kept pick (`which`: one wallet's, a trade or a claim): kept bytes are sent again (the same bytes), a kept
 *  signature is watched. Null: nothing kept. */
export async function resumePick(
  market: string,
  { signal, fetcher = fetch, sendEveryMs = 2_000, signer, kind, ...timing }: { signal?: AbortSignal } & KeptWhich & PickTiming = {},
): Promise<PickOutcome | null> {
  const kept = pendingFor(market, { signer, kind });
  if (kept === null) return null;
  const { slot, ...pick } = kept;
  let signature = pick.signature;
  if (signature === null) {
    signature = await sendKept(slot, { ...pick, transaction: pick.transaction!, tag: pick.tag! }, { signal, fetcher, everyMs: sendEveryMs, unsure: true });
    if (signature === null) return { state: "unconfirmed" };
  }
  return settle(slot, signature, { signal, fetcher, ...timing });
}

/** How many rounds a page follows a kept pick (a round watches about two minutes): about half an hour. */
const FOLLOW_ROUNDS = 15;

/**
 * Follows a kept pick until it is booked or failed, the page goes, or about half an hour passes: each round's outcome goes
 * to `onOutcome`. Throws a send's refusal (the kept bytes were never stored). Answers the last outcome.
 */
export async function followPick(
  market: string,
  { onOutcome, rounds = FOLLOW_ROUNDS, signal, ...rest }: { onOutcome?: (outcome: PickOutcome) => void; rounds?: number; signal?: AbortSignal } & KeptWhich & PickTiming = {},
): Promise<PickOutcome | null> {
  const gone = () => signal?.aborted === true;
  let last: PickOutcome | null = null;
  for (let round = 0; round < rounds && !gone(); round += 1) {
    const outcome = await resumePick(market, { signal, ...rest });
    if (outcome === null) return last;
    last = outcome;
    if (gone()) return last;
    onOutcome?.(outcome);
    if (outcome.state === "booked" || outcome.state === "failed") return last;
  }
  return last;
}
