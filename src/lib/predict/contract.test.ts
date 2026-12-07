import { describe, expect, it } from "vitest";

import {
  buildRequest,
  dollarsOf,
  isSubjectKey,
  microOf,
  PREDICT_CATEGORIES,
  PREDICT_ERRORS,
  PREDICT_EVENTS,
  quoteRequest,
  sendRequest,
  statusFilterOf,
  subjectKeyOf,
} from "./contract";

describe("the Predict contract", () => {
  it("lists the seven categories in their order", () => {
    expect(PREDICT_CATEGORIES.map((category) => category.label)).toEqual(["Perps", "Trader VS", "Platforms", "Cross-platform", "Clan Wars", "Tournaments", "Rankings"]);
  });

  it("names the eight events", () => {
    expect([...PREDICT_EVENTS]).toEqual(["battle_viewed", "trader_followed", "prediction_confirmed", "result_viewed", "card_shared", "referred_user_activated", "claim_confirmed", "creator_paid"]);
  });

  it("files every status under one hub filter, and lists no draft", () => {
    expect(statusFilterOf("open")).toBe("active");
    expect(statusFilterOf("closed")).toBe("closed");
    expect(statusFilterOf("observing")).toBe("closed");
    expect(statusFilterOf("awaiting_verification")).toBe("closed");
    expect(statusFilterOf("resolved")).toBe("resolved");
    expect(statusFilterOf("void")).toBe("resolved");
    expect(statusFilterOf("draft")).toBeNull();
  });

  it("writes a trader key the way the perps directory stores it", () => {
    expect(subjectKeyOf("0xAbCdEf0123456789aBcDeF0123456789AbCdEf01")).toBe("hl:0xabcdef0123456789abcdef0123456789abcdef01");
    expect(isSubjectKey("hl:0xabcdef0123456789abcdef0123456789abcdef01")).toBe(true);
    expect(isSubjectKey("hl:0xABCDEF0123456789abcdef0123456789abcdef01")).toBe(false);
    expect(isSubjectKey("fomo:abc")).toBe(false);
  });

  it("converts test dollars and micro-units exactly", () => {
    expect(dollarsOf("12500000")).toBe("12.5");
    expect(dollarsOf(1n)).toBe("0.000001");
    expect(dollarsOf(-2_000_000n)).toBe("-2");
    expect(microOf("12.5")).toBe(12_500_000n);
    expect(microOf("0.000001")).toBe(1n);
    expect(microOf("1.0000001")).toBeNull();
    expect(microOf("-1")).toBeNull();
    expect(microOf("abc")).toBeNull();
  });

  it("refuses bodies that are not exactly the contract's", () => {
    expect(quoteRequest.safeParse({ market: "m-1", side: "yes", amount: "1000000" }).success).toBe(true);
    expect(quoteRequest.safeParse({ market: "m-1", side: "yes", amount: "1.5" }).success).toBe(false);
    expect(quoteRequest.safeParse({ market: "m-1", side: "yes", amount: "0" }).success).toBe(false);
    expect(quoteRequest.safeParse({ market: "m-1", side: "maybe", amount: "1" }).success).toBe(false);
    expect(quoteRequest.safeParse({ market: "m-1", side: "yes", amount: "1", extra: 1 }).success).toBe(false);
    const wallet = "4icbTLZXZ3igP62svmWVkNE1ArqjrWxGTai63m4WHkpp";
    expect(buildRequest.safeParse({ action: "buy", market: "m-1", side: "no", amount: "5000000", minOut: "1", wallet, walletKind: "demo" }).success).toBe(true);
    expect(buildRequest.safeParse({ action: "claim", market: "m-1", wallet, walletKind: "own" }).success).toBe(true);
    expect(buildRequest.safeParse({ action: "sell", market: "m-1", wallet, walletKind: "own" }).success).toBe(false);
    expect(sendRequest.safeParse({ transaction: "AAAA", tag: "x".repeat(43) }).success).toBe(true);
    expect(sendRequest.safeParse({ transaction: "AAAA", tag: "short" }).success).toBe(false);
  });

  it("takes a sell: a quote of shares with action sell, a build of shares with the fewest dollars accepted", () => {
    const wallet = "4icbTLZXZ3igP62svmWVkNE1ArqjrWxGTai63m4WHkpp";
    expect(quoteRequest.safeParse({ market: "m-1", side: "yes", amount: "1000000", action: "sell" }).success).toBe(true);
    expect(quoteRequest.safeParse({ market: "m-1", side: "yes", amount: "1000000", action: "buy" }).success).toBe(true);
    expect(quoteRequest.safeParse({ market: "m-1", side: "yes", amount: "1000000", action: "claim" }).success).toBe(false);
    const sell = { action: "sell", market: "m-1", side: "no", amount: "31000000", minOut: "5000000", wallet, walletKind: "demo" };
    expect(buildRequest.safeParse(sell).success).toBe(true);
    // No referral code rides on a sell, and a sell names its side, its shares and its minimum.
    expect(buildRequest.safeParse({ ...sell, ref: "sharer01" }).success).toBe(false);
    for (const field of ["side", "amount", "minOut"]) expect(buildRequest.safeParse({ ...sell, [field]: undefined }).success).toBe(false);
  });

  it("gives every refusal a sentence", () => {
    for (const sentence of Object.values(PREDICT_ERRORS)) expect(sentence.length).toBeGreaterThan(10);
  });
});
