import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/db", () => ({ db: () => { throw new Error("no database in this test"); } }));

const { withOpening } = await import("./screen");
const { priceOf } = await import("./markets");

const OPENS = new Date("2026-12-04T16:13:30.000Z");
const created = { opensAt: OPENS, initialPriceBps: 5_000, createSignature: "sig" };

describe("the chart's opening price", () => {
  it("puts the price the market was created at first, at its opening time", () => {
    // Both picks came before the worker's first read, so the reads alone are flat at 52.
    const reads = [
      { at: "2026-12-04T16:15:00.000Z", yes: 0.52 },
      { at: "2026-12-04T16:21:00.000Z", yes: 0.52 },
    ];
    expect(withOpening(reads, created, true)).toEqual([{ at: OPENS.toISOString(), yes: 0.5 }, ...reads]);
    expect(withOpening([], created, true)).toEqual([{ at: OPENS.toISOString(), yes: 0.5 }]);
  });

  it("adds nothing for a market never created on the chain, a read at or before the opening, or a capped history", () => {
    const reads = [{ at: OPENS.toISOString(), yes: 0.5 }];
    expect(withOpening(reads, { ...created, createSignature: null }, true)).toEqual(reads);
    expect(withOpening(reads, created, true)).toEqual(reads);
    expect(withOpening([{ at: "2026-12-05T16:15:00.000Z", yes: 0.6 }], created, false)).toHaveLength(1);
    expect(withOpening(reads, null, true)).toEqual(reads);
  });
});

describe("the price a listed market shows before the worker's first read", () => {
  const row = { priceYes: null, priceReadAt: null, yesMint: "mint", createSignature: "sig", initialPriceBps: 5_000, opensAt: OPENS };

  it("is the price it was created at, dated at its opening", () => {
    // The first stored read can come 1 to 3 minutes after the opening; the page would draw no chance meanwhile.
    expect(priceOf(row)).toEqual({ yes: 0.5, readAt: OPENS.toISOString() });
  });

  it("gives way to the worker's read, and is null for a market not on chain", () => {
    const readAt = new Date("2026-12-04T16:15:00.000Z");
    expect(priceOf({ ...row, priceYes: 0.56, priceReadAt: readAt })).toEqual({ yes: 0.56, readAt: readAt.toISOString() });
    expect(priceOf({ ...row, yesMint: null })).toBeNull();
    expect(priceOf({ ...row, createSignature: null })).toBeNull();
  });
});
