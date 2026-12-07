import { deriveMarketPda } from "@pm-amm/sdk";
import { capitalPhi, phi } from "@pm-amm/sdk/math";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import { Connection, Keypair, PublicKey } from "@solana/web3.js";
import { describe, expect, it, vi } from "vitest";

vi.mock("server-only", () => ({}));

const { claimInstructions, COLLATERAL, engine, engineCallOf, impactBpsOf, marketState, NO_RESIDUALS_TO_CLAIM, pendingResiduals, PROGRAM, quoteBuy, quoteSell, reclaimInstructions, sellInstructions, swapOf } = await import("./engine");
type EngineMarket = import("./engine").EngineMarket;

const ATA_PROGRAM = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";
const COMPUTE_BUDGET = "ComputeBudget111111111111111111111111111111";
const NOW = 1_765_000_000;

/**
 * A market an hour from its end, accrued just now, whose reserves put YES at 0.8 and NO at 0.2 (pm-AMM: price =
 * Phi((y - x) / L), y = (y - x) Phi + L phi; L = 1,000,000 x sqrt(3,600) = 60,000,000 micro).
 */
function skewedMarket(): EngineMarket {
  return {
    address: Keypair.generate().publicKey,
    authority: Keypair.generate().publicKey,
    yesMint: Keypair.generate().publicKey,
    noMint: Keypair.generate().publicKey,
    endTs: NOW + 3_600,
    lastAccrualTs: NOW,
    resolved: false,
    winningSide: 0,
    reserveYes: 6_701_000,
    reserveNo: 57_198_000,
    lZero: 1_000_000,
    totalLpShares: 1n,
  };
}

describe("price impact is the picked side's own move", () => {
  it("reproduces a NO pick's numbers: 0.2005 -> 0.3222 is a 6,076 bps move, not the SDK's YES-relative 1,523", () => {
    expect(impactBpsOf(0.200454144, 0.322247262)).toBe(6_076);
  });

  it("a NO pick on a market at YES 0.8 reports the NO price's relative move, about four times the YES-relative figure", () => {
    const market = skewedMarket();
    expect(marketState(market, NOW).yes).toBeCloseTo(0.8, 2);
    const no = quoteBuy(market, "no", 10_000_000n, NOW);
    expect(no.priceBefore).toBeCloseTo(0.2, 2);
    expect(no.priceAfter).toBeGreaterThan(no.priceBefore);
    const move = no.priceAfter - no.priceBefore;
    expect(no.impactBps).toBe(Math.round((move / no.priceBefore) * 10_000));
    // The same absolute move measured against YES (what the SDK's priceImpact reports for any side).
    const yesRelativeBps = Math.round((move / (1 - no.priceBefore)) * 10_000);
    expect(no.impactBps).toBeGreaterThan(3 * yesRelativeBps);
  });

  it("is asymmetric the right way: the same amount moves the cheap side's price far more, relative to itself", () => {
    const market = skewedMarket();
    const yes = quoteBuy(market, "yes", 10_000_000n, NOW);
    const no = quoteBuy(market, "no", 10_000_000n, NOW);
    expect(yes.priceBefore).toBeCloseTo(0.8, 2);
    expect(yes.priceAfter).toBeGreaterThan(yes.priceBefore);
    expect(yes.impactBps).toBe(Math.round(((yes.priceAfter - yes.priceBefore) / yes.priceBefore) * 10_000));
    expect(no.impactBps).toBeGreaterThan(yes.impactBps);
    // Before and after are both the picked side's price, never YES's for a NO pick.
    expect(no.priceBefore + yes.priceBefore).toBeCloseTo(1, 9);
  });

  it("never reports zero impact for a price it cannot measure", () => {
    expect(impactBpsOf(0, 0.5)).toBe(10_000);
    expect(impactBpsOf(0.5, Number.NaN)).toBe(10_000);
  });
});

describe("a sell: shares back to the curve for test dollars, the 2% off the dollars out", () => {
  it("prices 10 YES on the market at 0.8 from the curve: about 7.75 dollars before the fee, the YES price falling", () => {
    const market = skewedMarket();
    const sell = quoteSell(market, "yes", 10_000_000n, NOW);
    // u = 0.8416 -> 0.675 (u - s/L); y = L(uΦ(u) + φ(u)) falls from 57.198 to about 49.45: c = 7.75.
    const gross = sell.dollarsOut + sell.fee;
    expect(Number(gross) / 1e6).toBeCloseTo(7.75, 1);
    expect(sell.fee).toBe((gross * 200n) / 10_000n);
    expect(sell.priceBefore).toBeCloseTo(0.8, 2);
    expect(sell.priceAfter).toBeLessThan(sell.priceBefore);
    expect(sell.priceAfter).toBeCloseTo(0.75, 2);
    expect(sell.impactBps).toBe(impactBpsOf(sell.priceBefore, sell.priceAfter));
    // The minimum is 1% under the estimate.
    expect(sell.minOut).toBe((sell.dollarsOut * 9_900n) / 10_000n);
  });

  it("a NO sell moves the NO price down (YES up), and pays at most what the shares are worth at the price before", () => {
    const market = skewedMarket();
    const sell = quoteSell(market, "no", 10_000_000n, NOW);
    expect(sell.priceBefore).toBeCloseTo(0.2, 2);
    expect(sell.priceAfter).toBeLessThan(sell.priceBefore);
    expect(Number(sell.dollarsOut + sell.fee)).toBeLessThan(10_000_000 * sell.priceBefore);
    expect(Number(sell.dollarsOut + sell.fee)).toBeGreaterThan(10_000_000 * sell.priceAfter);
  });

  it("agrees with the SDK's own buy: the shares a buy got, sold straight back, return the buy's dollars on the curve less the 2%", () => {
    // A pool exactly on the curve at YES 0.8 (u = 0.8416, L = 60,000,000): the skewed market's reserves are rounded to
    // thousands, and the SDK's buy carries that offset into its tokens.
    const L = 60_000_000;
    const u0 = 0.8416;
    const g = u0 * capitalPhi(u0) + phi(u0);
    const market = { ...skewedMarket(), reserveYes: L * (g - u0), reserveNo: L * g };
    for (const side of ["yes", "no"] as const) {
      const bought = quoteBuy(market, side, 10_000_000n, NOW);
      const net = 9_800_000; // the 98% of the 10 dollars that reached the pool
      const tokens = Number(bought.tokensOut);
      // The pool after that buy: the dollars mint pairs, the other side stays in the pool, the bought side leaves.
      const after =
        side === "yes"
          ? { ...market, reserveYes: market.reserveYes + net - tokens, reserveNo: market.reserveNo + net }
          : { ...market, reserveYes: market.reserveYes + net, reserveNo: market.reserveNo + net - tokens };
      const sold = quoteSell(after, side, bought.tokensOut, NOW);
      // The curve pays the 9.8 back (a micro or two of rounding), then the engine keeps 2% of it: 9.604.
      expect(Math.abs(Number(sold.dollarsOut + sold.fee) - net)).toBeLessThanOrEqual(3);
      expect(Math.abs(Number(sold.dollarsOut) - 9_604_000)).toBeLessThanOrEqual(3);
      expect(sold.priceAfter).toBeCloseTo(bought.priceBefore, 3);
    }
  });

  it("dust pays nothing, and a share never pays more than one dollar", () => {
    const market = skewedMarket();
    expect(quoteSell(market, "yes", 1n, NOW).dollarsOut).toBe(0n);
    const all = quoteSell(market, "no", 10_000_000_000n, NOW);
    expect(all.dollarsOut + all.fee).toBeLessThanOrEqual(10_000_000_000n);
  });

  it("builds: budget, the wallet's YES, NO and dollar accounts paid by the WALLET, then the swap the other way", async () => {
    const offline = new Connection("http://127.0.0.1:9");
    const address = deriveMarketPda(PROGRAM, 42n);
    const client = engine(offline);
    const market = { ...skewedMarket(), address, yesMint: client.yesMint(address), noMint: client.noMint(address) };
    const wallet = Keypair.generate().publicKey;
    const ixs = await sellInstructions(offline, { market, wallet, side: "no", sharesIn: 31_000_000n, minOut: 5_000_000n });
    expect(ixs.map((ix) => ix.programId.toBase58())).toEqual([COMPUTE_BUDGET, ATA_PROGRAM, ATA_PROGRAM, ATA_PROGRAM, PROGRAM.toBase58()]);
    const ataOf = (mint: PublicKey) => getAssociatedTokenAddressSync(mint, wallet, true);
    for (const [ix, mint] of [[ixs[1]!, market.yesMint], [ixs[2]!, market.noMint], [ixs[3]!, COLLATERAL]] as const) {
      expect(Array.from(ix.data)).toEqual([1]);
      expect([ix.keys[0]!.pubkey.equals(wallet), ix.keys[1]!.pubkey.equals(ataOf(mint)), ix.keys[2]!.pubkey.equals(wallet)]).toEqual([true, true, true]);
    }
    const swap = ixs[4]!;
    expect(swapOf(swap.data)).toEqual({ direction: "no_to_usdc", amountIn: 31_000_000n, minOut: 5_000_000n });
    expect(engineCallOf(swap.data)).toEqual({ kind: "sell", side: "no" });
    // The swap names the wallet as its signer, its dollars account, and the creator's fee account.
    expect(swap.keys[0]!.pubkey.equals(wallet) && swap.keys[0]!.isSigner).toBe(true);
    expect(swap.keys[6]!.pubkey.equals(ataOf(COLLATERAL))).toBe(true);
    expect(swap.keys[10]!.pubkey.equals(getAssociatedTokenAddressSync(COLLATERAL, market.authority, true))).toBe(true);
  });

  it("reads what an engine call does: buys and sells by side, a claim; a switch between sides or anything else is nothing", () => {
    const swap = (direction: number) => Uint8Array.from([248, 198, 158, 145, 225, 117, 135, 200, direction, ...new Array(16).fill(0)]);
    expect([0, 1, 2, 3, 4, 5].map((direction) => engineCallOf(swap(direction)))).toEqual([
      { kind: "buy", side: "yes" }, { kind: "buy", side: "no" }, { kind: "sell", side: "yes" }, { kind: "sell", side: "no" }, null, null,
    ]);
    expect(engineCallOf(Uint8Array.from([161, 215, 24, 59, 14, 236, 242, 221, 1, 0, 0, 0, 0, 0, 0, 0]))).toEqual({ kind: "claim", side: null });
    expect(engineCallOf(swap(9))).toBeNull();
    expect(engineCallOf(swap(2).subarray(0, 20))).toBeNull();
    expect(engineCallOf(Uint8Array.from([9]))).toBeNull();
  });
});

describe("a claim creates the wallet's YES, NO and test-dollar accounts first", () => {
  // The builders derive every account locally; a node that never answers proves no read happens.
  const offline = new Connection("http://127.0.0.1:9");

  it("compute budget, then three idempotent account creations paid by the fee payer, then the engine's claim", async () => {
    const market = skewedMarket();
    const wallet = Keypair.generate().publicKey;
    const feePayer = Keypair.generate().publicKey;
    const ixs = await claimInstructions(offline, { market, wallet, feePayer });
    expect(ixs.map((ix) => ix.programId.toBase58())).toEqual([COMPUTE_BUDGET, ATA_PROGRAM, ATA_PROGRAM, ATA_PROGRAM, PROGRAM.toBase58()]);

    const created = ixs.slice(1, 4).map((ix) => {
      // The idempotent create: data [1]; keys payer, account, owner, mint, system, token.
      expect(Array.from(ix.data)).toEqual([1]);
      expect(ix.keys[0]!.pubkey.equals(feePayer)).toBe(true);
      expect(ix.keys[0]!.isSigner).toBe(true);
      expect(ix.keys[2]!.pubkey.equals(wallet)).toBe(true);
      return { account: ix.keys[1]!.pubkey.toBase58(), mint: ix.keys[3]!.pubkey.toBase58() };
    });
    const ataOf = (mint: PublicKey) => getAssociatedTokenAddressSync(mint, wallet, true).toBase58();
    expect(created).toEqual([
      { account: ataOf(market.yesMint), mint: market.yesMint.toBase58() },
      { account: ataOf(market.noMint), mint: market.noMint.toBase58() },
      { account: ataOf(COLLATERAL), mint: COLLATERAL.toBase58() },
    ]);

    // The claim itself is signed by the wallet, never by the fee payer.
    const claim = ixs[4]!;
    expect(claim.keys.some((key) => key.isSigner && key.pubkey.equals(wallet))).toBe(true);
    expect(claim.keys.some((key) => key.isSigner && key.pubkey.equals(feePayer))).toBe(false);
  });
});

describe("taking the seed back: the authority's token accounts exist before the engine pays into them", () => {
  const offline = new Connection("http://127.0.0.1:9");
  /** A market whose mints are the ones the engine derives from its address, as on chain. */
  function chainMarket(): EngineMarket {
    const address = deriveMarketPda(PROGRAM, 42n);
    const client = engine(offline);
    return { ...skewedMarket(), address, yesMint: client.yesMint(address), noMint: client.noMint(address) };
  }
  const authority = Keypair.generate().publicKey;
  const ataOf = (mint: PublicKey) => getAssociatedTokenAddressSync(mint, authority, true);

  it("withdraw: budget, the YES and NO accounts created idempotently by the authority, then the withdraw paying into exactly those", async () => {
    const market = chainMarket();
    const ixs = await reclaimInstructions(offline, { authority, market, step: "withdraw", shares: 14_073_748_835_532_800_000_000n, pairs: 0n });
    expect(ixs.map((ix) => ix.programId.toBase58())).toEqual([COMPUTE_BUDGET, ATA_PROGRAM, ATA_PROGRAM, PROGRAM.toBase58()]);
    for (const [ix, mint] of [[ixs[1]!, market.yesMint], [ixs[2]!, market.noMint]] as const) {
      expect(Array.from(ix.data)).toEqual([1]);
      expect([ix.keys[0]!.pubkey.equals(authority), ix.keys[1]!.pubkey.equals(ataOf(mint)), ix.keys[2]!.pubkey.equals(authority), ix.keys[3]!.pubkey.equals(mint)]).toEqual([true, true, true, true]);
    }
    // The engine's withdraw: signer, market, collateral, yes mint, no mint, LP position, user YES, user NO, token program.
    const withdraw = ixs[3]!;
    expect(withdraw.keys[0]!.pubkey.equals(authority) && withdraw.keys[0]!.isSigner).toBe(true);
    expect([withdraw.keys[6]!.pubkey.equals(ataOf(market.yesMint)), withdraw.keys[7]!.pubkey.equals(ataOf(market.noMint))]).toEqual([true, true]);
  });

  it("redeem: also the test-dollar account, then the redeem of exactly the pairs asked; claim is the wallet claim with the authority paying", async () => {
    const market = chainMarket();
    const redeem = await reclaimInstructions(offline, { authority, market, step: "redeem", shares: 0n, pairs: 41_290_119n });
    expect(redeem.map((ix) => ix.programId.toBase58())).toEqual([COMPUTE_BUDGET, ATA_PROGRAM, ATA_PROGRAM, ATA_PROGRAM, PROGRAM.toBase58()]);
    expect(redeem[3]!.keys[1]!.pubkey.equals(ataOf(COLLATERAL))).toBe(true);
    // Anchor data: 8-byte discriminator, then the amount as u64 little-endian.
    expect(Buffer.from(redeem[4]!.data).readBigUInt64LE(8)).toBe(41_290_119n);
    const claim = await reclaimInstructions(offline, { authority, market, step: "claim", shares: 0n, pairs: 0n });
    expect(claim.map((ix) => ix.programId.toBase58())).toEqual([COMPUTE_BUDGET, ATA_PROGRAM, ATA_PROGRAM, ATA_PROGRAM, PROGRAM.toBase58()]);
    expect(claim.slice(1, 4).every((ix) => ix.keys[0]!.pubkey.equals(authority))).toBe(true);
  });

  it("residuals: the YES and NO accounts first, then the engine's claim_lp_residuals paying into exactly those", async () => {
    const market = chainMarket();
    const ixs = await reclaimInstructions(offline, { authority, market, step: "residuals", shares: 0n, pairs: 0n });
    expect(ixs.map((ix) => ix.programId.toBase58())).toEqual([COMPUTE_BUDGET, ATA_PROGRAM, ATA_PROGRAM, PROGRAM.toBase58()]);
    const residuals = ixs[3]!;
    // IDL claim_lp_residuals: discriminator, no args; accounts signer, market, yes mint, no mint, LP position, user YES, user NO, token program.
    // The discriminator as the IDL (@pm-amm/sdk src/idl/pm_amm.json) lists it.
    expect(Array.from(residuals.data)).toEqual([245, 137, 197, 230, 204, 93, 183, 28]);
    expect(residuals.keys[0]!.pubkey.equals(authority) && residuals.keys[0]!.isSigner).toBe(true);
    expect([residuals.keys[5]!.pubkey.equals(ataOf(market.yesMint)), residuals.keys[6]!.pubkey.equals(ataOf(market.noMint))]).toEqual([true, true]);
  });

  it("refuses a step with nothing to do", async () => {
    const market = chainMarket();
    await expect(reclaimInstructions(offline, { authority, market, step: "withdraw", shares: 0n, pairs: 0n })).rejects.toThrow(RangeError);
    await expect(reclaimInstructions(offline, { authority, market, step: "redeem", shares: 0n, pairs: 0n })).rejects.toThrow(RangeError);
  });

  describe("what a resolved market's LP position still owes, read from the engine's own simulated claim", () => {
    /** A connection whose simulation answers `value`; nothing leaves this process. */
    function simulating(value: { err: unknown; logs: string[] }) {
      const connection = new Connection("http://127.0.0.1:9");
      const seen: { sigVerify?: boolean }[] = [];
      connection.getLatestBlockhash = (async () => ({ blockhash: Keypair.generate().publicKey.toBase58(), lastValidBlockHeight: 1 })) as typeof connection.getLatestBlockhash;
      connection.simulateTransaction = (async (_tx: unknown, config: { sigVerify?: boolean }) => {
        seen.push(config);
        return { context: { slot: 1 }, value: { ...value, accounts: null, unitsConsumed: 1 } };
      }) as unknown as typeof connection.simulateTransaction;
      return { connection, seen };
    }
    const failed = (code: number, name: string) => ({
      err: { InstructionError: [3, { Custom: code }] },
      logs: [`Program log: AnchorError thrown in programs/pm_amm/src/instructions/claim_lp_residuals.rs:87. Error Code: ${name}. Error Number: ${code}. Error Message: x.`],
    });

    it("reads the amounts the engine prints, from a simulation that never verifies or sends a signature", async () => {
      const { connection, seen } = simulating({ err: null, logs: ["Program log: Instruction: ClaimLpResiduals", "Program log: Claimed: yes=49236129, no=50808202"] });
      expect(await pendingResiduals(connection, chainMarket(), authority)).toEqual({ yes: 49_236_129n, no: 50_808_202n });
      expect(seen).toEqual([expect.objectContaining({ sigVerify: false })]);
    });

    it("counts the engine's own NoResidualsToClaim as zero, and every other failure as unknown", async () => {
      expect(await pendingResiduals(simulating(failed(NO_RESIDUALS_TO_CLAIM, "NoResidualsToClaim")).connection, chainMarket(), authority)).toEqual({ yes: 0n, no: 0n });
      expect(await pendingResiduals(simulating(failed(6000, "MarketAlreadyResolved")).connection, chainMarket(), authority)).toBeNull();
      // The number alone is not enough: another program's 6011 is not the engine's "nothing left".
      expect(await pendingResiduals(simulating({ err: { InstructionError: [3, { Custom: 6011 }] }, logs: [] }).connection, chainMarket(), authority)).toBeNull();
      expect(await pendingResiduals(simulating({ err: null, logs: ["Program log: Instruction: ClaimLpResiduals"] }).connection, chainMarket(), authority)).toBeNull();
    });
  });
});
