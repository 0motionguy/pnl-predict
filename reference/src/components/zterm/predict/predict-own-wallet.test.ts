// @vitest-environment jsdom
import { PublicKey } from "@solana/web3.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/turnstile", () => ({ getTurnstileToken: async () => undefined }));

import type { ConnectedSigner } from "@/components/wallet/signer";
import { DEVNET_GENESIS_HASH } from "@/lib/predict/contract";

import {
  PredictRefusal, messageOf, ownAddressOf, ownTradeWallet, ownWallet, placePick, preferredSigner, preferSigner, refusalWords, signerKind, subscribeSigner,
} from "./predict-trade";

/**
 * THE VISITOR'S OWN WALLET IN THE TICKET. Who signs, and the
 * adapter from the signed-in wallet's signer (the pass window's, pass-sign.ts) to the ticket's `TradeWallet`. No key here:
 * the "wallet" is a mock that writes 64 fixed bytes where a signature goes.
 */

const OWNER = new PublicKey(new Uint8Array(32).fill(9));
const PNL = new PublicKey(new Uint8Array(32).fill(7));
/**
 * A transaction as the server builds one, in the wire format: two signature slots (PNL pays the fee, the visitor's wallet
 * signs second), both empty, then the message. The message's bytes stand in for the server's (the check reads only them).
 */
const built = (data = 1): Uint8Array => Uint8Array.from([2, ...new Uint8Array(128), 0x80, 1, 0, 1, ...PNL.toBytes(), ...OWNER.toBytes(), data]);
/** What a wallet answers: the same transaction with its signature slot filled (fixed bytes, no key). */
const signedAsIs = (bytes: Uint8Array): Uint8Array => {
  const out = Uint8Array.from(bytes);
  out.fill(5, 1 + 64, 1 + 128);
  return out;
};
const signer = (over: Partial<ConnectedSigner> = {}): ConnectedSigner => ({ name: "X WALLET", address: OWNER.toBase58(), signTransaction: async (bytes) => signedAsIs(bytes), ...over });

beforeEach(() => window.localStorage.clear());

describe("who signs", () => {
  const SOL = OWNER.toBase58();

  it("signed in with a Solana wallet: that wallet, by default", () => {
    const own = ownAddressOf({ signedIn: true, wallet: SOL });
    expect(own).toBe(SOL);
    expect(signerKind(own, null)).toBe("own");
    // The plain switch to the demo wallet, and back.
    expect(signerKind(own, "demo")).toBe("demo");
    expect(signerKind(own, "own")).toBe("own");
  });

  it("signed in without a Solana wallet (an Ethereum session wallet, or none read): the demo wallet, and no switch", () => {
    for (const wallet of ["0x00000000000000000000000000000000000000a1", null, ""]) {
      const own = ownAddressOf({ signedIn: true, wallet });
      expect([wallet, own]).toEqual([wallet, null]);
      expect(signerKind(own, null)).toBe("demo");
      expect(signerKind(own, "own")).toBe("demo");
    }
  });

  it("signed out: the demo wallet exactly as before, even with a wallet address in hand", () => {
    const own = ownAddressOf({ signedIn: false, wallet: SOL });
    expect(own).toBeNull();
    expect(signerKind(own, "own")).toBe("demo");
  });

  it("keeps the switch in this browser and tells every ticket on the page", () => {
    expect(preferredSigner()).toBeNull();
    const heard = vi.fn();
    const stop = subscribeSigner(heard);
    preferSigner("demo");
    expect(preferredSigner()).toBe("demo");
    expect(heard).toHaveBeenCalledTimes(1);
    stop();
    preferSigner("own");
    expect(preferredSigner()).toBe("own");
    expect(heard).toHaveBeenCalledTimes(1);
    // A kept value that is not a signer reads as no switch.
    window.localStorage.setItem("pnl.predict.signer.v1", "someone-else");
    expect(preferredSigner()).toBeNull();
  });
});

describe("the own wallet as the ticket's TradeWallet", () => {
  it("bytes in, signed bytes out: the server's bytes signed as they are, told it is Devnet", async () => {
    const sign = vi.fn(async (bytes: Uint8Array) => signedAsIs(bytes));
    const wallet = ownTradeWallet(OWNER.toBase58(), signer({ signTransaction: sign }));
    expect(wallet.kind).toBe("own");
    expect(wallet.address).toBe(OWNER.toBase58());
    const bytes = built();
    const out = await wallet.sign(bytes);
    expect(out).toEqual(signedAsIs(bytes));
    expect(sign).toHaveBeenCalledWith(bytes, "solana:devnet");
  });

  it("a wallet that never answers is refused at the app's sign timeout, never awaited for ever", async () => {
    const wallet = ownTradeWallet(OWNER.toBase58(), signer({ signTransaction: () => new Promise<Uint8Array>(() => undefined) }), { timeoutMs: 20 });
    await expect(wallet.sign(built())).rejects.toThrow("wallet_timeout");
  });

  it("refuses bytes the wallet changed (another message than the server built) before they are kept or sent", async () => {
    const wallet = ownTradeWallet(OWNER.toBase58(), signer({ signTransaction: async () => signedAsIs(built(2)) }));
    await expect(wallet.sign(built(1))).rejects.toThrow("transaction_changed");
    const garbage = ownTradeWallet(OWNER.toBase58(), signer({ signTransaction: async () => new Uint8Array([1, 2, 3]) }));
    await expect(garbage.sign(built())).rejects.toThrow("transaction_changed");
  });

  it("reads the message after the signatures, and refuses bytes that are not one transaction", () => {
    const tx = built(4);
    expect(messageOf(tx)).toEqual(tx.subarray(1 + 128));
    expect(messageOf(signedAsIs(tx))).toEqual(messageOf(tx));
    for (const bad of [new Uint8Array(), Uint8Array.from([0, 1, 2]), Uint8Array.from([2, ...new Uint8Array(100)]), Uint8Array.from([0xff, 0xff, 0xff, 1])]) expect(messageOf(bad)).toBeNull();
  });

  it("is never another account's wallet, and never a wallet that cannot sign", () => {
    expect(() => ownTradeWallet(OWNER.toBase58(), signer({ address: PNL.toBase58() }))).toThrow(PredictRefusal);
    expect(() => ownTradeWallet(OWNER.toBase58(), signer({ signTransaction: undefined }))).toThrow(PredictRefusal);
  });

  it("ownWallet connects at the press, and says plainly when the signed-in wallet is not in this browser", async () => {
    expect((await ownWallet(OWNER.toBase58(), { connect: async () => signer() })).kind).toBe("own");
    for (const connect of [async () => null, async () => signer({ address: PNL.toBase58() }), async () => { throw new Error("User rejected the request."); }]) {
      const refusal = await ownWallet(OWNER.toBase58(), { connect }).catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(PredictRefusal);
      expect((refusal as PredictRefusal).code).toBe("no_wallet");
      expect(refusalWords(refusal)).toBe("Connect the wallet you signed in with, or use the demo wallet. Nothing was sent.");
    }
  });

  it("carries a pick end to end: the build names the own wallet, the send carries the wallet's signed bytes", async () => {
    const tx = built();
    const calls: { path: string; body: Record<string, unknown> }[] = [];
    const answers: Record<string, unknown> = {
      build: { transaction: Buffer.from(tx).toString("base64"), tag: "tag-own", lastValidBlockHeight: 100, network: "solana:devnet", genesisHash: DEVNET_GENESIS_HASH, quote: null },
      send: { signature: "5ig" },
      status: { state: "booked", kind: "buy", position: null },
    };
    const fetcher = (async (url: string, init?: RequestInit) => {
      const path = String(url).replace("/api/v2/predict/", "");
      calls.push({ path, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
      return new Response(JSON.stringify(answers[path]), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    const wallet = await ownWallet(OWNER.toBase58(), { connect: async () => signer() });
    const outcome = await placePick({ market: "m1", side: "yes", amount: 10, minOut: "1", wallet }, { fetcher, sendEveryMs: 1, watchEveryMs: 1 });
    expect(outcome.state).toBe("booked");
    expect(calls.map((one) => one.path)).toEqual(["build", "send", "status"]);
    expect(calls[0]!.body).toMatchObject({ wallet: OWNER.toBase58(), walletKind: "own" });
    expect(calls[1]!.body).toEqual({ transaction: Buffer.from(signedAsIs(tx)).toString("base64"), tag: "tag-own" });
  });

  it("a wallet that declines sends nothing", async () => {
    const tx = built();
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ transaction: Buffer.from(tx).toString("base64"), tag: "t", lastValidBlockHeight: 1, network: "solana:devnet", genesisHash: DEVNET_GENESIS_HASH, quote: null }), { status: 200 })) as unknown as typeof fetch;
    const wallet = ownTradeWallet(OWNER.toBase58(), signer({ signTransaction: async () => { throw new Error("User rejected the request."); } }));
    const refusal = await placePick({ market: "m1", side: "yes", amount: 10, minOut: "1", wallet }, { fetcher }).catch((error: unknown) => error);
    expect((refusal as PredictRefusal).code).toBe("declined");
    expect(fetcher).toHaveBeenCalledTimes(1);
    expect(window.localStorage.getItem("pnl.predict.pending.v1")).toBeNull();
  });
});
