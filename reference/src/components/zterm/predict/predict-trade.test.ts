// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/turnstile", () => ({ getTurnstileToken: async () => undefined }));

import { DEVNET_GENESIS_HASH, MAINNET_GENESIS_HASH, PREDICT_ERRORS } from "@/lib/predict/contract";

import {
  PredictRefusal, claimWinnings, demoWallet, followPick, microText, pendingFor, placePick, placeSell, quoteSell, refusalWords, resumePick, walletPositions, watchPick, type PickStep, type TradeWallet,
} from "./predict-trade";

/** A route answer: the status and the JSON body the money routes send. */
/** `"drop"`: the request goes out and no answer comes back (a dropped connection). */
type Answer = { status: number; body: unknown } | "drop";
const ok = (body: unknown): Answer => ({ status: 200, body });
const refused = (code: string, status = 409): Answer => ({ status, body: { error: { code: "predict", predict: code } } });

/** A build answer as the server stamps it (trade.ts `compileTagged`): Devnet, and the genesis hash the wall saw. */
const BUILT = { transaction: "AAEC", tag: "tag-1", lastValidBlockHeight: 100, network: "solana:devnet", genesisHash: DEVNET_GENESIS_HASH, quote: null };
const POSITION = { market: "m1", slug: "s", question: "q", side: "yes", tokens: "47206388", cost: "25000000", status: "open", claimable: "0" };

/** A fetcher answering each route from its own queue, and the calls it saw. */
function routes(script: Partial<Record<string, Answer[]>>) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const fetcher = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    const path = String(url).replace("/api/v2/predict/", "");
    calls.push({ path, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    const next = script[path]?.shift();
    if (next === undefined) throw new Error(`no answer scripted for ${path}`);
    if (next === "drop") throw new TypeError("Failed to fetch");
    return new Response(JSON.stringify(next.body), { status: next.status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { fetcher, calls, seen: () => calls.map((one) => one.path) };
}

const wallet = (sign: TradeWallet["sign"] = async (bytes) => bytes): TradeWallet => ({ address: "Wa11et1111111111111111111111111111111111111", kind: "demo", sign });
/** The visitor's own wallet, another address in the same browser. */
const own = (sign: TradeWallet["sign"] = async (bytes) => bytes): TradeWallet => ({ address: "0wnWa11et11111111111111111111111111111111111", kind: "own", sign });
const FAST = { fundEveryMs: 1, sendEveryMs: 1, watchEveryMs: 1 };

beforeEach(() => window.localStorage.clear());

describe("placePick, the ticket's money path", () => {
  it("builds, signs the bytes as they are, sends, and books on the finalized answer", async () => {
    const { fetcher, calls, seen } = routes({
      build: [ok(BUILT)],
      send: [ok({ signature: "sig-1", state: "pending" })],
      status: [ok({ state: "pending", kind: "buy", position: null }), ok({ state: "booked", kind: "buy", position: POSITION })],
    });
    const signed: Uint8Array[] = [];
    const steps: PickStep[] = [];
    const outcome = await placePick(
      { market: "m1", side: "yes", amount: 25, minOut: "46734324", wallet: wallet(async (bytes) => (signed.push(bytes), Uint8Array.from([9, ...bytes]))) },
      { fetcher, onStep: (one) => steps.push(one), ...FAST },
    );
    expect(outcome).toEqual({ state: "booked", signature: "sig-1", position: POSITION });
    expect(seen()).toEqual(["build", "send", "status", "status"]);
    expect(calls[0].body).toEqual({ action: "buy", market: "m1", side: "yes", amount: "25000000", minOut: "46734324", wallet: wallet().address, walletKind: "demo" });
    expect(Array.from(signed[0])).toEqual([0, 1, 2]);
    expect(calls[1].body).toEqual({ transaction: "CQABAg==", tag: "tag-1" });
    expect(steps).toEqual(["prepare", "sign", "sent", "done"]);
    expect(pendingFor("m1")).toBeNull();
  });

  it("a wallet that has not passed the human check gets it (and its test funds) once, then builds again", async () => {
    const { fetcher, calls, seen } = routes({
      build: [refused("check_needed"), refused("not_enough_funds"), ok(BUILT)],
      fund: [ok({ state: "sent", source: "faucet", amount: "1000000000", signature: "fund-sig" })],
      send: [ok({ signature: "sig-2", state: "pending" })],
      status: [ok({ state: "booked", kind: "buy", position: null })],
    });
    const outcome = await placePick({ market: "m1", side: "no", amount: 10, minOut: "1", wallet: wallet() }, { fetcher, ...FAST });
    expect(outcome.state).toBe("booked");
    expect(seen()).toEqual(["build", "fund", "build", "build", "send", "status"]);
    // No site key here: the placeholder the development path takes, and production's widget replaces.
    expect(calls[1].body).toEqual({ wallet: wallet().address, walletKind: "demo", turnstile: "no-site-key" });
  });

  it("a funded wallet still short says so, and sends nothing", async () => {
    const { fetcher, seen } = routes({
      build: [refused("not_enough_funds")],
      fund: [ok({ state: "already_funded", source: null, amount: "0", signature: null })],
    });
    await expect(placePick({ market: "m1", side: "yes", amount: 50, minOut: "1", wallet: wallet() }, { fetcher, ...FAST })).rejects.toMatchObject({ code: "not_enough_funds" });
    expect(seen()).toEqual(["build", "fund"]);
  });

  it("a wallet that will not sign leaves nothing behind: no send, nothing kept", async () => {
    const { fetcher, seen } = routes({ build: [ok(BUILT)] });
    const no = wallet(async () => {
      throw new Error("user rejected");
    });
    const error = await placePick({ market: "m1", side: "yes", amount: 5, minOut: "1", wallet: no }, { fetcher, ...FAST }).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(PredictRefusal);
    expect((error as PredictRefusal).code).toBe("declined");
    expect(refusalWords(error)).toBe("The wallet did not sign. Nothing was sent.");
    expect(seen()).toEqual(["build"]);
    expect(pendingFor("m1")).toBeNull();
  });

  it("a refusal from a route is said in the contract's own words", async () => {
    const { fetcher } = routes({ build: [refused("market_not_open")] });
    const error = await placePick({ market: "m1", side: "yes", amount: 5, minOut: "1", wallet: wallet() }, { fetcher, ...FAST }).catch((e: unknown) => e);
    expect(refusalWords(error)).toBe(PREDICT_ERRORS.market_not_open);
  });

  it("a sent pick with no answer yet stays pending and is kept by its signature, so a reload asks again instead of sending", async () => {
    const pending = ok({ state: "pending", kind: "buy", position: null });
    const { fetcher } = routes({ build: [ok(BUILT)], send: [ok({ signature: "sig-3", state: "pending" })], status: Array.from({ length: 50 }, () => pending) });
    const outcome = await placePick({ market: "m1", side: "no", amount: 5, minOut: "1", wallet: wallet() }, { fetcher, ...FAST, watchEveryMs: 5, watchForMs: 40 });
    expect(outcome).toEqual({ state: "pending", signature: "sig-3" });
    expect(pendingFor("m1")).toMatchObject({ signature: "sig-3", side: "no", amount: 5 });
  });

  it("a refused status read is not the pick's answer: the watch keeps asking", async () => {
    const { fetcher } = routes({ status: [refused("rate_limited", 429), ok({ state: "failed", kind: "buy", position: null })] });
    expect(await watchPick("sig-4", { fetcher, everyMs: 1 })).toMatchObject({ state: "failed" });
  });
});

describe("a send whose answer is lost", () => {
  it("sends the SAME signed bytes again and books the pick: one build, one pick", async () => {
    const { fetcher, calls, seen } = routes({
      build: [ok(BUILT)],
      send: ["drop", ok({ signature: "sig-5", state: "pending" })],
      status: [ok({ state: "booked", kind: "buy", position: null })],
    });
    const outcome = await placePick({ market: "m1", side: "yes", amount: 5, minOut: "1", wallet: wallet() }, { fetcher, ...FAST });
    expect(outcome).toMatchObject({ state: "booked", signature: "sig-5" });
    expect(seen()).toEqual(["build", "send", "send", "status"]);
    expect(calls[2].body).toEqual(calls[1].body);
    expect(pendingFor("m1")).toBeNull();
  });

  it("still unanswered: the signed bytes stay kept, and a reload sends them again instead of building a second pick", async () => {
    const first = routes({ build: [ok(BUILT)], send: ["drop", "drop", "drop", "drop"] });
    const outcome = await placePick({ market: "m1", side: "no", amount: 5, minOut: "1", wallet: wallet() }, { fetcher: first.fetcher, ...FAST });
    expect(outcome).toEqual({ state: "unconfirmed" });
    expect(refusalWords(new PredictRefusal("unknown", "send"))).not.toMatch(/Nothing was taken/);
    const kept = pendingFor("m1");
    expect(kept).toMatchObject({ signature: null, transaction: "AAEC", tag: "tag-1", side: "no" });

    const reload = routes({ send: [ok({ signature: "sig-6", state: "pending" })], status: [ok({ state: "booked", kind: "buy", position: null })] });
    expect(await resumePick("m1", { fetcher: reload.fetcher, ...FAST })).toMatchObject({ state: "booked", signature: "sig-6" });
    expect(reload.seen()).toEqual(["send", "status"]);
    expect(reload.calls[0].body).toEqual(first.calls[1].body);
    expect(pendingFor("m1")).toBeNull();
  });

  it("after a lost answer, a door that only says 'too many tries' keeps the bytes; a Predict refusal proves they were never stored", async () => {
    const busy = routes({ build: [ok(BUILT)], send: ["drop", refused("rate_limited", 429), refused("rate_limited", 429), refused("rate_limited", 429)] });
    expect(await placePick({ market: "m1", side: "yes", amount: 5, minOut: "1", wallet: wallet() }, { fetcher: busy.fetcher, ...FAST })).toEqual({ state: "unconfirmed" });
    expect(pendingFor("m1")).not.toBeNull();

    const never = routes({ send: [refused("not_prepared_here")] });
    const error = await resumePick("m1", { fetcher: never.fetcher, ...FAST }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "not_prepared_here", stage: "send" });
    expect(pendingFor("m1")).toBeNull();
  });

  it("a send refused on its first try forgets the bytes: nothing was stored", async () => {
    const { fetcher } = routes({ build: [ok(BUILT)], send: [refused("in_flight")] });
    await expect(placePick({ market: "m1", side: "yes", amount: 5, minOut: "1", wallet: wallet() }, { fetcher, ...FAST })).rejects.toMatchObject({ code: "in_flight" });
    expect(pendingFor("m1")).toBeNull();
  });

  it("followPick carries a kept signature to its answer across rounds", async () => {
    const { fetcher } = routes({ build: [ok(BUILT)], send: [ok({ signature: "sig-7", state: "pending" })], status: [ok({ state: "pending", kind: "buy", position: null })] });
    expect(await placePick({ market: "m1", side: "yes", amount: 5, minOut: "1", wallet: wallet() }, { fetcher, ...FAST, watchForMs: 0 })).toEqual({ state: "pending", signature: "sig-7" });
    const later = routes({ status: [ok({ state: "pending", kind: "buy", position: null }), ok({ state: "booked", kind: "buy", position: POSITION })] });
    const seenOutcomes: string[] = [];
    const last = await followPick("m1", { fetcher: later.fetcher, ...FAST, watchForMs: 0, onOutcome: (one) => seenOutcomes.push(one.state) });
    expect(seenOutcomes).toEqual(["pending", "booked"]);
    expect(last).toMatchObject({ state: "booked", signature: "sig-7" });
    expect(pendingFor("m1")).toBeNull();
  });
});

describe("placeSell, shares back to the market", () => {
  const SELL_QUOTE = {
    action: "sell", market: "m1", side: "no", sharesIn: "31000000", dollarsOut: "6060000", fee: "123673", priceBefore: 0.2, priceAfter: 0.18, impactBps: 1_000, minOut: "5999400",
    networkCost: { lamports: 10_000, paidBy: "pnl" }, expiresAt: "2026-12-05T15:00:15.000Z",
  };
  const SOLD = { ...POSITION, side: "no", tokens: "16000000", cost: "5161290" };

  it("quotes a sell of a position's shares: the quote call with action sell", async () => {
    const { fetcher, calls } = routes({ quote: [ok(SELL_QUOTE)] });
    expect(await quoteSell({ market: "m1", side: "no", shares: "31000000" }, fetcher)).toEqual(SELL_QUOTE);
    expect(calls[0].body).toEqual({ market: "m1", side: "no", amount: "31000000", action: "sell" });
  });

  it("builds the sell of the shares at the fewest dollars, signs it as it is, sends it, books it; no test funds asked", async () => {
    const { fetcher, calls, seen } = routes({
      build: [ok({ ...BUILT, quote: SELL_QUOTE })],
      send: [ok({ signature: "sell-1", state: "pending" })],
      status: [ok({ state: "pending", kind: "sell", position: null }), ok({ state: "booked", kind: "sell", position: SOLD })],
    });
    const steps: PickStep[] = [];
    const outcome = await placeSell(
      { market: "m1", side: "no", shares: "15000000", minOut: "2900000", wallet: wallet(async (bytes) => Uint8Array.from([9, ...bytes])) },
      { fetcher, onStep: (one) => steps.push(one), ...FAST },
    );
    expect(outcome).toEqual({ state: "booked", signature: "sell-1", position: SOLD });
    expect(seen()).toEqual(["build", "send", "status", "status"]);
    expect(calls[0].body).toEqual({ action: "sell", market: "m1", side: "no", amount: "15000000", minOut: "2900000", wallet: wallet().address, walletKind: "demo" });
    expect(calls[1].body).toEqual({ transaction: "CQABAg==", tag: "tag-1" });
    expect(steps).toEqual(["prepare", "sign", "sent", "done"]);
    expect(pendingFor("m1")).toBeNull();
  });

  it("a sell the server refuses is said in the contract's words; no funding step, nothing kept", async () => {
    const { fetcher, seen } = routes({ build: [refused("not_enough_shares")] });
    const error = await placeSell({ market: "m1", side: "yes", shares: "99000000", minOut: "1", wallet: wallet() }, { fetcher, ...FAST }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "not_enough_shares", stage: "build" });
    expect(refusalWords(error)).toBe(PREDICT_ERRORS.not_enough_shares);
    expect(seen()).toEqual(["build"]);
    expect(pendingFor("m1")).toBeNull();
  });

  it("a sell whose answer is lost is kept as a sell, and followPick sends the same bytes and carries it to its answer", async () => {
    const first = routes({ build: [ok({ ...BUILT, quote: SELL_QUOTE })], send: ["drop", "drop", "drop", "drop"] });
    expect(await placeSell({ market: "m1", side: "no", shares: "31000000", minOut: "5999400", wallet: wallet() }, { fetcher: first.fetcher, ...FAST })).toEqual({ state: "unconfirmed" });
    expect(pendingFor("m1")).toMatchObject({ kind: "sell", side: "no", amount: 31, signature: null, transaction: "AAEC", tag: "tag-1" });

    const reload = routes({ send: [ok({ signature: "sell-2", state: "pending" })], status: [ok({ state: "booked", kind: "sell", position: null })] });
    const last = await followPick("m1", { fetcher: reload.fetcher, ...FAST });
    expect(last).toEqual({ state: "booked", signature: "sell-2", position: null });
    expect(reload.seen()).toEqual(["send", "status"]);
    expect(reload.calls[0].body).toEqual(first.calls[1].body);
    expect(pendingFor("m1")).toBeNull();
  });

  it("shares or a minimum the contract cannot carry are refused before any call", async () => {
    const { fetcher, seen } = routes({});
    for (const [shares, minOut] of [["31.5", "1"], ["0", "1"], ["31000000", ""], ["-5", "1"]]) {
      await expect(placeSell({ market: "m1", side: "no", shares, minOut, wallet: wallet() }, { fetcher, ...FAST })).rejects.toMatchObject({ code: "invalid_request" });
    }
    await expect(quoteSell({ market: "m1", side: "no", shares: "1e6" }, fetcher)).rejects.toMatchObject({ code: "invalid_request" });
    expect(seen()).toEqual([]);
  });
});

describe("the claim on a settled market", () => {
  it("builds the claim, signs it as it is, keeps it, sends it and books it on the finalized answer", async () => {
    const { fetcher, calls, seen } = routes({
      build: [ok(BUILT)],
      send: [ok({ signature: "claim-1", state: "pending" })],
      status: [ok({ state: "booked", kind: "claim", position: null })],
    });
    const steps: PickStep[] = [];
    const outcome = await claimWinnings({ market: "m1", wallet: wallet() }, { fetcher, onStep: (one) => steps.push(one), ...FAST });
    expect(outcome).toMatchObject({ state: "booked", signature: "claim-1" });
    expect(calls[0].body).toEqual({ action: "claim", market: "m1", wallet: wallet().address, walletKind: "demo" });
    expect(seen()).toEqual(["build", "send", "status"]);
    expect(steps).toEqual(["prepare", "sign", "sent", "done"]);
    expect(pendingFor("m1")).toBeNull();
  });

  it("a claim whose answer is lost is kept as a claim and resumed with the same bytes", async () => {
    const first = routes({ build: [ok(BUILT)], send: ["drop", "drop", "drop", "drop"] });
    expect(await claimWinnings({ market: "m1", wallet: wallet() }, { fetcher: first.fetcher, ...FAST })).toEqual({ state: "unconfirmed" });
    expect(pendingFor("m1")).toMatchObject({ kind: "claim", signature: null });
    const reload = routes({ send: [ok({ signature: "claim-2", state: "pending" })], status: [ok({ state: "booked", kind: "claim", position: null })] });
    expect(await resumePick("m1", { fetcher: reload.fetcher, ...FAST })).toMatchObject({ state: "booked", signature: "claim-2" });
    expect(reload.calls[0].body).toEqual(first.calls[1].body);
  });

  it("a claim refused is said in the contract's words; nothing kept", async () => {
    const { fetcher } = routes({ build: [refused("nothing_to_claim")] });
    const error = await claimWinnings({ market: "m1", wallet: wallet() }, { fetcher, ...FAST }).catch((e: unknown) => e);
    expect(refusalWords(error)).toBe(PREDICT_ERRORS.nothing_to_claim);
    expect(pendingFor("m1")).toBeNull();
  });

  it("walletPositions reads the wallet's positions; demoWallet never makes a key when asked not to", async () => {
    const { fetcher, calls } = routes({ positions: [ok({ positions: [POSITION] })] });
    expect(await walletPositions("Wa11et1111111111111111111111111111111111111", fetcher)).toEqual([POSITION]);
    expect(calls[0].body).toEqual({ wallet: "Wa11et1111111111111111111111111111111111111" });
    expect(await demoWallet({ make: false })).toBeNull();
    expect(window.localStorage.getItem("pnl.predict.demo.v1")).toBeNull();
  });
});

describe("a lost answer, the other cases", () => {
  it("a fund call that does not answer is said as test funds not arrived, never as a pick on its way", async () => {
    const { fetcher } = routes({ build: [refused("check_needed")], fund: [refused("unanswered", 503)] });
    const error = await placePick({ market: "m1", side: "yes", amount: 5, minOut: "1", wallet: wallet() }, { fetcher, ...FAST }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "unanswered", stage: "fund" });
    expect(refusalWords(error)).toBe("Test funds have not arrived yet. Nothing was sent; try again in a minute.");
    expect(refusalWords(new PredictRefusal("rate_limited", "fund"))).toBe("You've had your test funds for now. Nothing was sent; try again later.");
  });

  it("leaving before the signature stops the pick: nothing signed, nothing sent", async () => {
    const ctl = new AbortController();
    const { fetcher, seen } = routes({ build: [ok(BUILT)] });
    const signer = vi.fn(async (bytes: Uint8Array) => bytes);
    const going = placePick({ market: "m1", side: "yes", amount: 5, minOut: "1", wallet: wallet(signer) }, { fetcher, signal: ctl.signal, ...FAST });
    ctl.abort();
    await expect(going).rejects.toMatchObject({ code: "stopped" });
    expect(signer).not.toHaveBeenCalled();
    expect(seen()).not.toContain("send");
  });

  it("a status body that is not a status is not the pick's answer: the watch keeps asking", async () => {
    const { fetcher } = routes({ status: [ok({ hello: "proxy" }), ok({ state: "booked", kind: "buy", position: null })] });
    expect(await watchPick("sig-8", { fetcher, everyMs: 1 })).toMatchObject({ state: "booked" });
  });

  it("an inherited key is not a Predict code", async () => {
    const { fetcher } = routes({ build: [refused("toString")] });
    const error = await placePick({ market: "m1", side: "yes", amount: 5, minOut: "1", wallet: wallet() }, { fetcher, ...FAST }).catch((e: unknown) => e);
    expect((error as PredictRefusal).code).toBe("unknown");
    expect(typeof refusalWords(error)).toBe("string");
  });

  it("amounts go out as the contract's micro-units, and one the contract cannot carry is refused before any call", async () => {
    expect(microText(25)).toBe("25000000");
    expect(microText(2.5)).toBe("2500000");
    expect(microText(0.1 + 0.2)).toBeNull();
    const { fetcher, seen } = routes({});
    await expect(placePick({ market: "m1", side: "yes", amount: 0.1 + 0.2, minOut: "1", wallet: wallet() }, { fetcher, ...FAST })).rejects.toMatchObject({ code: "invalid_request" });
    expect(seen()).toEqual([]);
  });
});

describe("demoWallet", () => {
  it("never overwrites a key already kept (another tab made it first), and moves an unreadable one aside", async () => {
    const first = await demoWallet();
    const kept = window.localStorage.getItem("pnl.predict.demo.v1");
    expect((await demoWallet())?.address).toBe(first?.address);
    expect(window.localStorage.getItem("pnl.predict.demo.v1")).toBe(kept);

    window.localStorage.setItem("pnl.predict.demo.v1", "not base64 !!");
    const fresh = await demoWallet();
    expect(fresh?.setAside).toBe(true);
    expect(fresh?.address).not.toBe(first?.address);
    const aside = Object.keys(window.localStorage).filter((k) => k.startsWith("pnl.predict.demo.v1.unreadable."));
    expect(aside.map((k) => window.localStorage.getItem(k))).toEqual(["not base64 !!"]);
  });

  it("two tabs on first use: the key another tab wrote between this tab's read and its write wins, both use it", async () => {
    const other = await demoWallet();
    const theirs = window.localStorage.getItem("pnl.predict.demo.v1");
    // This tab read before the other tab wrote: its first read saw nothing.
    const read = vi.spyOn(Storage.prototype, "getItem").mockImplementationOnce(() => null);
    const mine = await demoWallet();
    read.mockRestore();
    expect(mine?.address).toBe(other?.address);
    expect(window.localStorage.getItem("pnl.predict.demo.v1")).toBe(theirs);
  });

  it("makes one key in this browser and keeps it: the same address after a reload", async () => {
    const first = await demoWallet();
    const again = await demoWallet();
    expect(first?.kind).toBe("demo");
    expect(first?.address).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);
    expect(again?.address).toBe(first?.address);
  });
});

describe("Devnet's bytes only, and one kept trade per wallet", () => {
  it("a build answer without Devnet's network and genesis hash never reaches the wallet, and nothing is kept or sent", async () => {
    for (const stamp of [{ network: "solana:mainnet", genesisHash: DEVNET_GENESIS_HASH }, { network: "solana:devnet", genesisHash: MAINNET_GENESIS_HASH }, { network: undefined, genesisHash: undefined }]) {
      window.localStorage.clear();
      const { fetcher, seen } = routes({ build: [ok({ ...BUILT, ...stamp })] });
      const sign = vi.fn(async (bytes: Uint8Array) => bytes);
      const error = await placePick({ market: "m1", side: "yes", amount: 5, minOut: "1", wallet: wallet(sign) }, { fetcher, ...FAST }).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "not_devnet" });
      expect(refusalWords(error)).toBe(PREDICT_ERRORS.not_devnet);
      expect(sign).not.toHaveBeenCalled();
      expect(seen()).toEqual(["build"]);
      expect(pendingFor("m1")).toBeNull();
    }
  });

  it("the demo wallet's unanswered pick is kept as its own; the visitor's own wallet then picks in the same market", async () => {
    const lost = routes({ build: [ok(BUILT)], send: ["drop", "drop", "drop", "drop"] });
    expect(await placePick({ market: "m1", side: "no", amount: 5, minOut: "1", wallet: wallet() }, { fetcher: lost.fetcher, ...FAST })).toEqual({ state: "unconfirmed" });
    const demoKept = pendingFor("m1", { kind: "trade", signer: { kind: "demo", address: null } });
    expect(demoKept).toMatchObject({ wallet: wallet().address, walletKind: "demo", signature: null, transaction: "AAEC" });
    // The own wallet holds nothing kept here: its press builds its own pick.
    expect(pendingFor("m1", { kind: "trade", signer: { kind: "own", address: own().address } })).toBeNull();
    const mine = routes({ build: [ok({ ...BUILT, tag: "tag-own" })], send: [ok({ signature: "sig-own", state: "pending" })], status: [ok({ state: "booked", kind: "buy", position: POSITION })] });
    expect(await placePick({ market: "m1", side: "yes", amount: 5, minOut: "1", wallet: own() }, { fetcher: mine.fetcher, ...FAST })).toMatchObject({ state: "booked", signature: "sig-own" });
    expect(mine.seen()).toEqual(["build", "send", "status"]);
    // The demo wallet's kept bytes are still there, and still go out as the same bytes for that wallet alone.
    expect(pendingFor("m1", { kind: "trade", signer: { kind: "demo", address: wallet().address } })).toMatchObject({ transaction: "AAEC", tag: "tag-1" });
    const reload = routes({ send: [ok({ signature: "sig-demo", state: "pending" })], status: [ok({ state: "booked", kind: "buy", position: null })] });
    expect(await followPick("m1", { fetcher: reload.fetcher, ...FAST, kind: "trade", signer: { kind: "demo", address: null } })).toMatchObject({ state: "booked", signature: "sig-demo" });
    expect(reload.calls[0].body).toEqual(lost.calls[1].body);
    expect(pendingFor("m1")).toBeNull();
  });

  it("a wallet's kept claim and another wallet's kept pick in one market are followed apart", async () => {
    const pick = routes({ build: [ok(BUILT)], send: ["drop", "drop", "drop", "drop"] });
    await placePick({ market: "m1", side: "no", amount: 5, minOut: "1", wallet: own() }, { fetcher: pick.fetcher, ...FAST });
    const claim = routes({ build: [ok({ ...BUILT, tag: "tag-claim" })], send: ["drop", "drop", "drop", "drop"] });
    expect(await claimWinnings({ market: "m1", wallet: wallet() }, { fetcher: claim.fetcher, ...FAST })).toEqual({ state: "unconfirmed" });
    expect(pendingFor("m1", { kind: "claim" })).toMatchObject({ kind: "claim", walletKind: "demo", tag: "tag-claim" });
    expect(pendingFor("m1", { kind: "trade" })).toMatchObject({ kind: "buy", walletKind: "own", tag: "tag-1" });
    expect(pendingFor("m1", { kind: "claim", signer: { kind: "own", address: own().address } })).toBeNull();
  });

  it("an entry kept by an older build (no wallet on it) still resumes, for whichever wallet asks", async () => {
    window.localStorage.setItem("pnl.predict.pending.v1", JSON.stringify({ m1: { kind: "buy", signature: "sig-old", transaction: null, tag: null, side: "yes", amount: 5, at: Date.now() } }));
    expect(pendingFor("m1", { kind: "trade", signer: { kind: "own", address: own().address } })).toMatchObject({ signature: "sig-old", wallet: null, walletKind: null });
    const later = routes({ status: [ok({ state: "booked", kind: "buy", position: POSITION })] });
    expect(await resumePick("m1", { fetcher: later.fetcher, ...FAST })).toMatchObject({ state: "booked", signature: "sig-old" });
    expect(pendingFor("m1")).toBeNull();
  });
});
