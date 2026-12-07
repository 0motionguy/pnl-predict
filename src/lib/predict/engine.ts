import "server-only";

import { PmAmmClient, PROTOCOL_DAO, type MarketAccount } from "@pm-amm/sdk";
import { capitalPhi, estimateSwapOutput, i80f48ToNumber, phi, priceFromReserves } from "@pm-amm/sdk/math";
import { createAssociatedTokenAccountIdempotentInstruction, getAssociatedTokenAddressSync, unpackAccount } from "@solana/spl-token";
import { ComputeBudgetProgram, PublicKey, TransactionMessage, VersionedTransaction, type AccountInfo, type Connection, type TransactionInstruction } from "@solana/web3.js";

import { ENGINE_FEE_BPS, PREDICT_PROGRAM_ID, TEST_USDC_MINT, type PredictSide } from "@/lib/predict/contract";

import { assertTestCollateral } from "./wall";

/**
 * THE ENGINE ADAPTER: everything Predict asks of PREDICT (pm-AMM), and nothing else. Another
 * engine means another adapter and no other change. Every function takes a Connection the Devnet wall handed out
 * (wall.ts); none of them signs. They build instructions and read accounts; the callers sign (the operator's
 * authority, the visitor's wallet, the fund wallet as fee payer) and send.
 *
 * Declared unsupported here: refund, cancel, more than two outcomes, a second lock on resolution (the engine lets its
 * authority resolve any time after the close; PNL's settle call is the lock).
 *
 * Measured in stage 0 (on Devnet): a market's address is known from its client-chosen id before it is created;
 * a server-built buy signed by another wallet lands with the message unchanged; the creator account receives exactly
 * 1% of a buy; resolving early, buying after the close, resolving twice and replaying a send are all refused; the
 * seed can be withdrawn after the close before the result; a claim pays 1:1 and closes the wallet's two token
 * accounts.
 */

export const PROGRAM = new PublicKey(PREDICT_PROGRAM_ID);
export const COLLATERAL = new PublicKey(TEST_USDC_MINT);
/** The swap and create instructions are heavy (the SDK's own budget). */
const HEAVY_UNITS = 1_400_000;

export const engine = (connection: Connection): PmAmmClient => PmAmmClient.readOnly(connection, PROGRAM, COLLATERAL, { commitment: "confirmed" });

/** The engine's numeric market ids are 48-bit. PNL draws its own, records it, then creates. */
export const MAX_MARKET_ID = 2n ** 48n - 1n;

export interface EngineMarket {
  address: PublicKey;
  authority: PublicKey;
  yesMint: PublicKey;
  noMint: PublicKey;
  endTs: number;
  lastAccrualTs: number;
  resolved: boolean;
  /** 1 = YES, 2 = NO, 0 = none (as the engine stores it). */
  winningSide: number;
  reserveYes: number;
  reserveNo: number;
  lZero: number;
  totalLpShares: bigint;
}

export async function readMarket(connection: Connection, address: PublicKey): Promise<EngineMarket | null> {
  const account: MarketAccount | null = await engine(connection).fetchMarket(address);
  if (account === null) return null;
  assertTestCollateral(account.collateralMint as PublicKey);
  return {
    address,
    authority: account.authority as PublicKey,
    yesMint: account.yesMint as PublicKey,
    noMint: account.noMint as PublicKey,
    endTs: Number(account.endTs.toString()),
    lastAccrualTs: Number(account.lastAccrualTs.toString()),
    resolved: account.resolved,
    winningSide: account.winningSide,
    reserveYes: i80f48ToNumber(account.reserveYes),
    reserveNo: i80f48ToNumber(account.reserveNo),
    lZero: i80f48ToNumber(account.lZero),
    totalLpShares: BigInt(account.totalLpShares.toString()),
  };
}

/**
 * The price NOW. Stored reserves date from the last accrual, and every swap accrues first, so they are rescaled to
 * today's L_eff before quoting (the engine team's quickstart: quoting stale reserves over-promises by 15-80% on an
 * idle market).
 */
export function marketState(market: EngineMarket, nowSeconds: number): { x: number; y: number; lEff: number; yes: number } {
  const lEff = market.lZero * Math.sqrt(Math.max(market.endTs - nowSeconds, 1));
  const lLast = market.lZero * Math.sqrt(Math.max(market.endTs - market.lastAccrualTs, 1));
  const x = market.reserveYes * (lEff / lLast);
  const y = market.reserveNo * (lEff / lLast);
  return { x, y, lEff, yes: priceFromReserves(x, y, lEff) };
}

export interface EngineQuote {
  tokensOut: bigint;
  fee: bigint;
  priceBefore: number;
  priceAfter: number;
  impactBps: number;
  minOut: bigint;
}

/**
 * A buy of `side` for `amountIn` micro test dollars. The 2% comes off the dollar leg and the engine's estimate is
 * fee-unaware, so the estimate runs on the 98% that reaches the pool. `slippageBps` sets the minimum out the build
 * will carry (the transaction fails below it: the price guard, not the clock).
 */
export function quoteBuy(market: EngineMarket, side: PredictSide, amountIn: bigint, nowSeconds: number, slippageBps = 100): EngineQuote {
  const state = marketState(market, nowSeconds);
  const fee = (amountIn * BigInt(ENGINE_FEE_BPS)) / 10_000n;
  const net = Number(amountIn - fee);
  const estimate = estimateSwapOutput(state.x, state.y, state.lEff, net, side);
  const tokensOut = BigInt(Math.max(0, Math.floor(estimate.output)));
  const priceBefore = side === "yes" ? state.yes : 1 - state.yes;
  const priceAfter = side === "yes" ? estimate.priceAfter : 1 - estimate.priceAfter;
  const minOut = (tokensOut * BigInt(10_000 - slippageBps)) / 10_000n;
  return { tokensOut, fee, priceBefore, priceAfter, impactBps: impactBpsOf(priceBefore, priceAfter), minOut };
}

export interface EngineSellQuote {
  /** Test dollars to the wallet after the engine's 2%. */
  dollarsOut: bigint;
  fee: bigint;
  priceBefore: number;
  priceAfter: number;
  impactBps: number;
  minOut: bigint;
}

/**
 * A sell of `sharesIn` shares of `side` for test dollars (the engine's yes_to_usdc / no_to_usdc). The SDK's estimate
 * covers buys only, so this is the pm-AMM curve itself: the pool lies on x = L(uΦ(u) + φ(u) − u), y = L(uΦ(u) + φ(u))
 * with u = (y − x) / L. Selling s YES burns c of them with c NO out of the pool into c dollars and leaves the other
 * s − c YES in the pool: x' = x + s − c, y' = y − c, so u' = u − s/L exactly and c = y − y'. Selling NO mirrors it:
 * u' = u + s/L, c = y + s − y'. y and y' are both read off the curve (y = L·g(u)), so stored reserves a little off
 * the float curve never leak into the payout. The 2% comes off the c the curve pays out (the SDK's notes: "off the
 * curve output on a sell"); `slippageBps` sets the fewest dollars the build carries.
 */
export function quoteSell(market: EngineMarket, side: PredictSide, sharesIn: bigint, nowSeconds: number, slippageBps = 100): EngineSellQuote {
  const state = marketState(market, nowSeconds);
  const shares = Number(sharesIn);
  const yOf = (u: number): number => state.lEff * (u * capitalPhi(u) + phi(u));
  const u = (state.y - state.x) / state.lEff;
  const after = side === "yes" ? u - shares / state.lEff : u + shares / state.lEff;
  const curve = side === "yes" ? yOf(u) - yOf(after) : shares - (yOf(after) - yOf(u));
  // A share never pays more than one test dollar.
  const gross = BigInt(Math.max(0, Math.min(Math.floor(curve), shares)));
  const fee = (gross * BigInt(ENGINE_FEE_BPS)) / 10_000n;
  const dollarsOut = gross - fee;
  const yesAfter = capitalPhi(after);
  const priceBefore = side === "yes" ? state.yes : 1 - state.yes;
  const priceAfter = side === "yes" ? yesAfter : 1 - yesAfter;
  const minOut = (dollarsOut * BigInt(10_000 - slippageBps)) / 10_000n;
  return { dollarsOut, fee, priceBefore, priceAfter, impactBps: impactBpsOf(priceBefore, priceAfter), minOut };
}

/**
 * Price impact of the side the visitor picked: how far THAT side's price moves, relative to where it stood. The SDK's
 * own `priceImpact` is relative to YES, so for a NO pick it understates the move (1,523 bps reported while the NO price
 * rose from 0.2005 to 0.3222, a 6,076 bps move).
 */
export function impactBpsOf(priceBefore: number, priceAfter: number): number {
  if (!(priceBefore > 0) || !Number.isFinite(priceAfter)) return 10_000;
  return Math.round((Math.abs(priceAfter - priceBefore) / priceBefore) * 10_000);
}

const ata = (mint: PublicKey, owner: PublicKey): PublicKey => getAssociatedTokenAddressSync(mint, owner, true);

/**
 * The visitor's buy: compute budget, both outcome token accounts (rent paid by `rentPayer`: the fund wallet, or the
 * visitor's own wallet when it holds the SOL, trade.ts), the swap. The wallet's test-dollar account is not created
 * here: a buy spends from it, so a wallet without one has nothing to buy with.
 */
export async function buyInstructions(
  connection: Connection,
  input: { market: EngineMarket; wallet: PublicKey; side: PredictSide; amountIn: bigint; minOut: bigint; feePayer: PublicKey; rentPayer?: PublicKey },
): Promise<TransactionInstruction[]> {
  const { market, wallet } = input;
  const rentPayer = input.rentPayer ?? input.feePayer;
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: HEAVY_UNITS }),
    createAssociatedTokenAccountIdempotentInstruction(rentPayer, ata(market.yesMint, wallet), wallet, market.yesMint),
    createAssociatedTokenAccountIdempotentInstruction(rentPayer, ata(market.noMint, wallet), wallet, market.noMint),
    await engine(connection).ix.swap({
      signer: wallet,
      market: market.address,
      direction: input.side === "yes" ? "usdcToYes" : "usdcToNo",
      amountIn: input.amountIn,
      minOutput: input.minOut,
      creatorAuthority: market.authority,
      collateralMint: COLLATERAL,
    }),
  ];
}

/**
 * The visitor's sell while picks are open: compute budget, the wallet's YES, NO and test-dollar accounts (the swap names
 * all three, and pays the dollars into the last), then the engine's own swap the other way (yesToUsdc / noToUsdc). A
 * wallet that picked through PNL holds all three already, so the creates cost nothing; their rent payer is the WALLET,
 * never the fund wallet (trade.ts refuses a sell that would need rent the wallet cannot pay), so PNL pays a sell's network
 * fee and nothing else, even if an account were closed between the build and the send.
 */
export async function sellInstructions(
  connection: Connection,
  input: { market: EngineMarket; wallet: PublicKey; side: PredictSide; sharesIn: bigint; minOut: bigint },
): Promise<TransactionInstruction[]> {
  const { market, wallet } = input;
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: HEAVY_UNITS }),
    createAssociatedTokenAccountIdempotentInstruction(wallet, ata(market.yesMint, wallet), wallet, market.yesMint),
    createAssociatedTokenAccountIdempotentInstruction(wallet, ata(market.noMint, wallet), wallet, market.noMint),
    createAssociatedTokenAccountIdempotentInstruction(wallet, ata(COLLATERAL, wallet), wallet, COLLATERAL),
    await engine(connection).ix.swap({
      signer: wallet,
      market: market.address,
      direction: input.side === "yes" ? "yesToUsdc" : "noToUsdc",
      amountIn: input.sharesIn,
      minOutput: input.minOut,
      creatorAuthority: market.authority,
      collateralMint: COLLATERAL,
    }),
  ];
}

/**
 * The visitor's claim after the result: the engine burns both sides, pays the winning one 1:1, closes the accounts.
 * The claim needs the wallet's YES, NO and test-dollar accounts to exist (the SDK's own send helper creates them
 * first): a wallet that holds only the winning side, or emptied its test-dollar account, could not claim otherwise
 * They are created idempotently, so an existing one costs nothing. The rent of a missing
 * one is paid by `rentPayer` (the fee payer by default): the claim closes those accounts and hands their rent to the
 * claimant, so trade.ts decides who pays it.
 */
export async function claimInstructions(connection: Connection, input: { market: EngineMarket; wallet: PublicKey; feePayer: PublicKey; rentPayer?: PublicKey }): Promise<TransactionInstruction[]> {
  const { market, wallet } = input;
  const rentPayer = input.rentPayer ?? input.feePayer;
  return [
    // The SDK's own claim asks for the heavy budget; a limit costs nothing without a priority fee.
    ComputeBudgetProgram.setComputeUnitLimit({ units: HEAVY_UNITS }),
    createAssociatedTokenAccountIdempotentInstruction(rentPayer, ata(market.yesMint, wallet), wallet, market.yesMint),
    createAssociatedTokenAccountIdempotentInstruction(rentPayer, ata(market.noMint, wallet), wallet, market.noMint),
    createAssociatedTokenAccountIdempotentInstruction(rentPayer, ata(COLLATERAL, wallet), wallet, COLLATERAL),
    await engine(connection).ix.claimWinnings({ signer: wallet, market: market.address, collateralMint: COLLATERAL }),
  ];
}

/** One v0 transaction, unsigned, paid for by `feePayer`, on a fresh blockhash. */
export async function compile(connection: Connection, feePayer: PublicKey, instructions: TransactionInstruction[]): Promise<{ transaction: VersionedTransaction; lastValidBlockHeight: number; blockhash: string }> {
  const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash("confirmed");
  const message = new TransactionMessage({ payerKey: feePayer, recentBlockhash: blockhash, instructions }).compileToV0Message();
  return { transaction: new VersionedTransaction(message), lastValidBlockHeight, blockhash };
}

// -----------------------------------------------------------------------------------------------------------------
// Operator side (the authority key signs these; never an anonymous request)
// -----------------------------------------------------------------------------------------------------------------

/**
 * Create and seed a market in one transaction. The id is PNL's (drawn and stored before this is sent), so the
 * address is known whatever happens to the answer. The engine also wants the DAO's and the authority's test-dollar
 * accounts to exist (the fee lands there); they are created idempotently in the same transaction.
 */
export async function createMarketInstructions(
  connection: Connection,
  input: { authority: PublicKey; marketId: bigint; endTs: number; name: string; initialPriceBps: number; seedMicro: bigint },
): Promise<TransactionInstruction[]> {
  if (input.marketId <= 0n || input.marketId > MAX_MARKET_ID) throw new RangeError("market id out of the engine's range");
  if (Buffer.byteLength(input.name, "utf8") < 1 || Buffer.byteLength(input.name, "utf8") > 64) throw new RangeError("market name must be 1 to 64 bytes");
  const client = engine(connection);
  const market = client.marketPda(input.marketId);
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: HEAVY_UNITS }),
    createAssociatedTokenAccountIdempotentInstruction(input.authority, ata(COLLATERAL, PROTOCOL_DAO), PROTOCOL_DAO, COLLATERAL),
    createAssociatedTokenAccountIdempotentInstruction(input.authority, ata(COLLATERAL, input.authority), input.authority, COLLATERAL),
    await client.ix.initializeMarket({ authority: input.authority, marketId: input.marketId, endTs: input.endTs, name: input.name, initialPriceBps: input.initialPriceBps, collateralMint: COLLATERAL }),
    await client.ix.depositLiquidity({ signer: input.authority, market, amount: input.seedMicro, collateralMint: COLLATERAL }),
  ];
}

export const marketAddressOf = (connection: Connection, marketId: bigint): PublicKey => engine(connection).marketPda(marketId);

export async function resolveInstructions(connection: Connection, input: { authority: PublicKey; market: PublicKey; side: PredictSide }): Promise<TransactionInstruction[]> {
  return [ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), await engine(connection).ix.resolveMarket({ signer: input.authority, market: input.market, side: input.side })];
}

/** What the authority still holds of a market's seed: its LP shares (Q64.64, as the engine counts them) and the YES and
 *  NO tokens in its own accounts (micro units). */
export interface SeedHolding {
  shares: bigint;
  /**
   * YES+NO tokens an open LP position still holds as excess (the IDL's `excess_yes` + `excess_no`; the SDK's own type
   * omits them, its IDL decoder returns them). A withdraw of every share closes the position (stage 0), so this is
   * above zero only for a position that is still open with no shares.
   */
  residuals: bigint;
  yes: bigint;
  no: bigint;
}

const unitsOf = (value: unknown): bigint => (value === null || value === undefined ? 0n : BigInt(String(value)));

export async function readSeedHolding(connection: Connection, market: EngineMarket, owner: PublicKey): Promise<SeedHolding> {
  const yesAccount = ata(market.yesMint, owner);
  const noAccount = ata(market.noMint, owner);
  const [position, accounts] = await Promise.all([engine(connection).fetchLpPosition(market.address, owner), connection.getMultipleAccountsInfo([yesAccount, noAccount], "confirmed")]);
  const amount = (address: PublicKey, info: AccountInfo<Buffer> | null | undefined): bigint => (info ? unpackAccount(address, info).amount : 0n);
  const excess = position as { excessYes?: unknown; excessNo?: unknown } | null;
  return {
    shares: position === null ? 0n : BigInt(position.shares.toString()),
    residuals: excess === null ? 0n : unitsOf(excess.excessYes) + unitsOf(excess.excessNo),
    yes: amount(yesAccount, accounts[0]),
    no: amount(noAccount, accounts[1]),
  };
}

/** The engine's error number for a residuals claim with nothing left (its IDL: NoResidualsToClaim). */
export const NO_RESIDUALS_TO_CLAIM = 6011;

/**
 * What `claim_lp_residuals` would hand `owner` right now, read by SIMULATING it (nothing is signed or sent), or null
 * when the simulation fails or prints no amounts. After the result the engine refuses `withdraw_liquidity`
 * (MarketAlreadyResolved, error 6000: six refusals in a short Devnet life), and the position's stored excess does
 * not show the residuals still pending against its per-share checkpoints (it read 0 while the claim paid
 * yes=49236129, no=50808202). The engine's own answer is the only exact one; its "nothing left" is a zero.
 */
export async function pendingResiduals(connection: Connection, market: EngineMarket, owner: PublicKey): Promise<{ yes: bigint; no: bigint } | null> {
  const instructions = await reclaimInstructions(connection, { authority: owner, market, step: "residuals", shares: 0n, pairs: 0n });
  const { transaction } = await compile(connection, owner, instructions);
  const simulated = await connection.simulateTransaction(transaction, { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" });
  const logs = simulated.value.logs ?? [];
  if (simulated.value.err !== null) {
    // The engine's own "nothing left" (NoResidualsToClaim, 6011: seen on Devnet once the claim had landed) is a zero;
    // any other failure is unknown, and the operator signs nothing on an unknown.
    const custom = (simulated.value.err as { InstructionError?: [number, { Custom?: number } | string] }).InstructionError?.[1];
    const nothingLeft = typeof custom === "object" && custom?.Custom === NO_RESIDUALS_TO_CLAIM && logs.some((line) => line.includes("Error Code: NoResidualsToClaim."));
    return nothingLeft ? { yes: 0n, no: 0n } : null;
  }
  for (const line of logs) {
    const match = /^Program log: Claimed: yes=(\d+), no=(\d+)$/.exec(line);
    if (match !== null) return { yes: BigInt(match[1]!), no: BigInt(match[2]!) };
  }
  return null;
}

/**
 * The seed back, one step at a time, each from what the chain shows (operator.ts `reclaim`):
 *   withdraw  every LP share, ONLY before the result (the engine refuses it once resolved); the engine pays the
 *             pending residuals and hands back YES and NO tokens (IDL: "auto-claims pending residuals, then mints
 *             proportional YES+NO tokens"). The authority's YES and NO accounts are created first: an authority that
 *             never traded has none, and the withdraw needs them
 *   residuals `claim_lp_residuals` ("allowed at any time, including after resolution") moves the position's excess
 *             and pending YES/NO to the authority's accounts: an open position with no shares that still holds
 *             excess, or, after the result, a position whose shares can no longer be withdrawn (`pendingResiduals`)
 *   redeem    matched YES+NO pairs, 1 test dollar each ("always valid, pre- or post-resolution")
 *   claim     after the result: the winning side 1:1, the losing side burnt, both accounts closed (stage 0's order:
 *             41.29 of a 50-dollar seed came back)
 * The authority pays its own fees and rent; no other key signs.
 */
export type ReclaimStep = "withdraw" | "residuals" | "redeem" | "claim";

export async function reclaimInstructions(connection: Connection, input: { authority: PublicKey; market: EngineMarket; step: ReclaimStep; shares: bigint; pairs: bigint }): Promise<TransactionInstruction[]> {
  const { authority, market } = input;
  if (input.step === "claim") return claimInstructions(connection, { market, wallet: authority, feePayer: authority });
  const client = engine(connection);
  const accounts = [
    createAssociatedTokenAccountIdempotentInstruction(authority, ata(market.yesMint, authority), authority, market.yesMint),
    createAssociatedTokenAccountIdempotentInstruction(authority, ata(market.noMint, authority), authority, market.noMint),
  ];
  if (input.step === "withdraw") {
    if (input.shares <= 0n) throw new RangeError("nothing to withdraw");
    return [ComputeBudgetProgram.setComputeUnitLimit({ units: HEAVY_UNITS }), ...accounts, await client.ix.withdrawLiquidity({ signer: authority, market: market.address, sharesToBurn: input.shares, collateralMint: COLLATERAL })];
  }
  if (input.step === "residuals") return [ComputeBudgetProgram.setComputeUnitLimit({ units: HEAVY_UNITS }), ...accounts, await client.ix.claimLpResiduals({ signer: authority, market: market.address })];
  if (input.pairs <= 0n) throw new RangeError("no pairs to redeem");
  return [
    ComputeBudgetProgram.setComputeUnitLimit({ units: HEAVY_UNITS }),
    ...accounts,
    createAssociatedTokenAccountIdempotentInstruction(authority, ata(COLLATERAL, authority), authority, COLLATERAL),
    await client.ix.redeemPair({ signer: authority, market: market.address, amount: input.pairs, collateralMint: COLLATERAL }),
  ];
}

export const COMPUTE_BUDGET_PROGRAM_ID = ComputeBudgetProgram.programId.toBase58();
export const TOKEN_ACCOUNT_PROGRAM_ID = "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL"; // associated token account program

/** The only programs a Predict transaction the fund wallet pays for may call (relay.ts checks every instruction). */
export const ALLOWED_PROGRAMS: readonly string[] = [COMPUTE_BUDGET_PROGRAM_ID, TOKEN_ACCOUNT_PROGRAM_ID, PREDICT_PROGRAM_ID];

/** Anchor instruction discriminators from the engine's IDL (@pm-amm/sdk src/idl/pm_amm.json). */
export const SWAP_DISCRIMINATOR = Buffer.from([248, 198, 158, 145, 225, 117, 135, 200]);
export const CLAIM_DISCRIMINATOR = Buffer.from([161, 215, 24, 59, 14, 236, 242, 221]);
/** SwapDirection in IDL order. */
export const SWAP_DIRECTIONS = ["usdc_to_yes", "usdc_to_no", "yes_to_usdc", "no_to_usdc", "yes_to_no", "no_to_yes"] as const;
export type SwapDirection = (typeof SWAP_DIRECTIONS)[number];

const startsWith = (data: Uint8Array, prefix: Buffer): boolean => data.length >= prefix.length && prefix.equals(Buffer.from(data.subarray(0, prefix.length)));

/** A swap's direction and its two amounts from the instruction's data, or null when it is no readable swap. Pure. */
export function swapOf(data: Uint8Array): { direction: SwapDirection; amountIn: bigint; minOut: bigint } | null {
  if (!startsWith(data, SWAP_DISCRIMINATOR) || data.length < 25) return null;
  const direction = SWAP_DIRECTIONS[data[8]!];
  if (direction === undefined) return null;
  const view = Buffer.from(data.subarray(9, 25));
  return { direction, amountIn: view.readBigUInt64LE(0), minOut: view.readBigUInt64LE(8) };
}

export const isClaimData = (data: Uint8Array): boolean => startsWith(data, CLAIM_DISCRIMINATOR);

/**
 * What one engine instruction of a transaction the fund wallet would pay for does: a buy (dollars to one side), a sell
 * (one side to dollars) or a claim. Anything else, a switch between sides included, is null: never co-signed. Pure.
 */
export function engineCallOf(data: Uint8Array): { kind: "buy" | "sell"; side: PredictSide } | { kind: "claim"; side: null } | null {
  if (isClaimData(data)) return { kind: "claim", side: null };
  const swap = swapOf(data);
  if (swap === null) return null;
  if (swap.direction === "usdc_to_yes" || swap.direction === "usdc_to_no") return { kind: "buy", side: swap.direction === "usdc_to_yes" ? "yes" : "no" };
  if (swap.direction === "yes_to_usdc" || swap.direction === "no_to_usdc") return { kind: "sell", side: swap.direction === "yes_to_usdc" ? "yes" : "no" };
  return null;
}
