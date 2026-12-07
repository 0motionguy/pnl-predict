import { describe, expect, it } from "vitest";

import { splitFee } from "./fees";

const sum = (split: ReturnType<typeof splitFee>): bigint => split.traders.reduce((total, part) => total + part.amount, 0n) + split.referral + split.pnl;

describe("splitFee", () => {
  it("holds the fee example: 1,000 in, 2.5 + 2.5 traders, 2 referrer, 3 PNL", () => {
    // 1,000 test dollars = 1e9 micro; the engine's 2% = 20 dollars; the creator half c = 10 dollars = 1e7 micro.
    const split = splitFee(10_000_000n, ["hl:0xa", "hl:0xb"], true);
    expect(split.traders).toEqual([
      { beneficiary: "hl:0xa", amount: 2_500_000n },
      { beneficiary: "hl:0xb", amount: 2_500_000n },
    ]);
    expect(split.referral).toBe(2_000_000n);
    expect(split.pnl).toBe(3_000_000n);
    expect(sum(split)).toBe(10_000_000n);
  });

  it("gives the referral share to PNL when the wallet has no referrer", () => {
    const split = splitFee(10_000_000n, ["hl:0xa", "hl:0xb"], false);
    expect(split.referral).toBe(0n);
    expect(split.pnl).toBe(5_000_000n);
  });

  it("gives one featured trader the whole pool", () => {
    const split = splitFee(10_000_000n, ["hl:0xa"], true);
    expect(split.traders).toEqual([{ beneficiary: "hl:0xa", amount: 5_000_000n }]);
    expect(split.referral).toBe(2_000_000n);
    expect(split.pnl).toBe(3_000_000n);
  });

  it("leaves the rounding dust with PNL and never pays more than the receipt", () => {
    for (const receipt of [0n, 1n, 2n, 3n, 7n, 11n, 99n, 100_001n, 123_456_789n]) {
      for (const beneficiaries of [[], ["a"], ["a", "b"], ["a", "b", "c"]]) {
        for (const referred of [true, false]) {
          const split = splitFee(receipt, beneficiaries, referred);
          expect(sum(split)).toBe(receipt);
          expect(split.pnl >= 0n).toBe(true);
          const amounts = split.traders.map((part) => part.amount);
          expect(new Set(amounts.map(String)).size <= 1).toBe(true);
        }
      }
    }
    const odd = splitFee(7n, ["a", "b"], true);
    expect(odd.traders.map((part) => part.amount)).toEqual([1n, 1n]);
    expect(odd.referral).toBe(1n); // floor((7 - 3) x 40%) = 1
    expect(odd.pnl).toBe(4n);
  });

  it("refuses a negative receipt and a beneficiary listed twice", () => {
    expect(() => splitFee(-1n, ["a"], false)).toThrow(RangeError);
    expect(() => splitFee(10n, ["a", "a"], false)).toThrow(RangeError);
  });
});
