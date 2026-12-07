import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Predict's referral gate: a sharer's code binds only when it has a real owner who is
 * neither the trading wallet nor another wallet of the same X account.
 */

vi.mock("server-only", () => ({}));

const fake = vi.hoisted(() => ({
  codes: new Map<string, string>(),
  identities: [] as { wallet: string; xUserId: string }[],
}));

vi.mock("@/lib/db", () => ({
  db: () => ({
    referralCode: {
      findFirst: async ({ where }: { where: { code: string } }) => (fake.codes.has(where.code) ? { wallet: fake.codes.get(where.code)! } : null),
    },
    xIdentityWallet: {
      findMany: async ({ where }: { where: { wallet: { in: string[] } } }) => fake.identities.filter((row) => where.wallet.in.includes(row.wallet)),
    },
  }),
}));

const { predictReferrerOf } = await import("./referral");

beforeEach(() => {
  fake.codes = new Map([["sharer01", "OWNER"]]);
  fake.identities = [];
});

describe("predictReferrerOf", () => {
  it("a code with a real owner who is someone else binds", async () => {
    fake.identities = [{ wallet: "OWNER", xUserId: "x1" }, { wallet: "TRADER", xUserId: "x2" }];
    expect(await predictReferrerOf("sharer01", "TRADER")).toEqual({ ok: true, referrerWallet: "OWNER" });
  });

  it("a code nobody owns is unknown", async () => {
    expect(await predictReferrerOf("nobody", "TRADER")).toEqual({ ok: false, reason: "unknown" });
  });

  it("the owner's own wallet is refused", async () => {
    expect(await predictReferrerOf("sharer01", "OWNER")).toEqual({ ok: false, reason: "self" });
  });

  it("two wallets of one X account are refused", async () => {
    fake.identities = [{ wallet: "OWNER", xUserId: "x1" }, { wallet: "TRADER", xUserId: "x9" }, { wallet: "TRADER", xUserId: "x1" }];
    expect(await predictReferrerOf("sharer01", "TRADER")).toEqual({ ok: false, reason: "same_x" });
  });

  it("an X account held by the trader alone, or by the owner alone, refuses nothing", async () => {
    fake.identities = [{ wallet: "TRADER", xUserId: "x1" }];
    expect((await predictReferrerOf("sharer01", "TRADER")).ok).toBe(true);
    fake.identities = [{ wallet: "OWNER", xUserId: "x1" }];
    expect((await predictReferrerOf("sharer01", "TRADER")).ok).toBe(true);
  });
});
