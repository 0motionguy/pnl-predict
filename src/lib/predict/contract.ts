import { z } from "zod";

/**
 * PNL PREDICT: THE ONE TYPED MARKET CONTRACT.
 *
 * The money path (storage, engine adapter, routes, worker, result service) and the screens (hub, market page, ticket,
 * cards) meet here. Everything a screen draws
 * and every body a trade call takes or answers is declared below; the screens build against these types and the
 * fixtures in `fixtures.ts` (each marked `fixture: true` and labelled on screen, never served in production).
 *
 * This module is safe on the client: no server import, no key, no node URL. Money amounts cross the wire as
 * strings of whole micro-units (6 decimals, the test dollar's), never as floats.
 */

export const PREDICT_CONTRACT_VERSION = 1 as const;

// ---------------------------------------------------------------------------------------------------------------
// The network. Devnet only, test funds only. The server's Devnet wall (src/lib/predict/wall.ts) checks every node
// against the genesis hash and every market against the test-dollar mint below BEFORE anything is signed; the
// engine's program id is the same on mainnet, so these constants are the only thing between a wrong setting and
// a real market. They are code, never settings.
// ---------------------------------------------------------------------------------------------------------------

export const PREDICT_NETWORK = "solana:devnet" as const;
export type PredictNetwork = typeof PREDICT_NETWORK;
export const DEVNET_GENESIS_HASH = "EtWTRABZaYq6iMfeYKouRu166VU2xqa1wcaWoxPkrZBG";
/** Named so the wall can refuse them by name. */
export const MAINNET_GENESIS_HASH = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
export const MAINNET_USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
/** PREDICT (pm-AMM). The same address on Devnet and mainnet. */
export const PREDICT_PROGRAM_ID = "GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y";
/** The engine team's Devnet test dollar (mUSDC). */
export const TEST_USDC_MINT = "3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ";
export const TEST_USDC_DECIMALS = 6;
export const MICRO_PER_DOLLAR = 1_000_000n;
/** The label every Predict screen carries. */
export const TEST_FUNDS_LABEL = "Devnet, test funds";

/**
 * The smallest sell, in micro shares: one share, unless it is everything the wallet holds of that side. Every send takes
 * a slot of the rations all visitors share, so a sell has a floor as a pick has its one test dollar.
 */
export const MIN_SELL_SHARES_MICRO = 1_000_000n;

/** The engine takes 2% of the dollar leg of every trade: 1% to its DAO, 1% to the market's creator account. */
export const ENGINE_FEE_BPS = 200;
/**
 * The shortest market the engine accepts is 300 s by the CHAIN's clock, but its SDK starts from the local clock:
 * a 300-second market was refused on Devnet. PNL opens nothing shorter than this.
 */
export const MIN_MARKET_SECONDS = 360;

// ---------------------------------------------------------------------------------------------------------------
// The catalogue: seven categories, in this order. A category with no open market shows "no active
// market"; it is never filled with an invented one.
// ---------------------------------------------------------------------------------------------------------------

export const PREDICT_CATEGORIES = [
  { id: "perps", label: "Perps" },
  { id: "trader_vs", label: "Trader VS" },
  { id: "platforms", label: "Platforms" },
  { id: "cross_platform", label: "Cross-platform" },
  { id: "clan_wars", label: "Clan Wars" },
  { id: "tournaments", label: "Tournaments" },
  { id: "rankings", label: "Rankings" },
] as const;
export type PredictCategory = (typeof PREDICT_CATEGORIES)[number]["id"];
export const PREDICT_CATEGORY_IDS = PREDICT_CATEGORIES.map((category) => category.id) as [PredictCategory, ...PredictCategory[]];

/**
 * One parameterized record: binary thresholds and head-to-head comparisons. `versus_asset` is trader vs BTC/SOL: a
 * head-to-head between one trader's account return and a coin's price return.
 *
 * Three more types: who leads a board, will a trader be liquidated, will a coin touch a price. The engine is two
 * outcomes only, so each is a YES/NO market:
 *   field        one option of a field of two to five traders: YES if `rules.pick` earns the most of them. The options
 *                of one field are separate markets sharing `rules.group`; they settle on ONE shared reading, so at most
 *                one option ever wins (a tie at the top: every option NO).
 *   liquidation  YES if Hyperliquid liquidates any part of the trader's `rules.coin` `rules.side` position in the window.
 *   price_touch  YES if Hyperliquid's `rules.asset` perp trades at or beyond `rules.level` in any five-minute candle of
 *                the window (`rules.direction` up: at or above; down: at or below).
 */
export type PredictTemplate = "threshold" | "head_to_head" | "versus_asset" | "field" | "liquidation" | "price_touch";
export const PREDICT_TEMPLATES: readonly PredictTemplate[] = ["threshold", "head_to_head", "versus_asset", "field", "liquidation", "price_touch"];

/**
 * A market's life. `open`: picks are taken. `closed`: picks are over, the measurement has not started.
 * `observing`: the measured window runs. `awaiting_verification`: the window ended; the stored reading waits for the
 * operator's settle (24h) or the worker's check (rounds). `resolved`: the result is on chain and claims pay.
 * `void`: no complete reading came in time; never resolved, nothing paid (said on the ticket before anyone trades).
 */
export const PREDICT_STATUSES = ["draft", "open", "closed", "observing", "awaiting_verification", "resolved", "void"] as const;
export type PredictStatus = (typeof PREDICT_STATUSES)[number];

/** How the hub filters: active (open), closed (closed, observing, awaiting), resolved (resolved, void). */
export type PredictStatusFilter = "active" | "closed" | "resolved";
export function statusFilterOf(status: PredictStatus): PredictStatusFilter | null {
  if (status === "open") return "active";
  if (status === "closed" || status === "observing" || status === "awaiting_verification") return "closed";
  if (status === "resolved" || status === "void") return "resolved";
  return null; // a draft is never listed
}

export type PredictSide = "yes" | "no";
/** `demo`: a key the ticket made and keeps in this browser. `own`: a wallet the person connected. */
export type WalletKind = "demo" | "own";

// ---------------------------------------------------------------------------------------------------------------
// Subjects and rules
// ---------------------------------------------------------------------------------------------------------------

/** The canonical key of a Hyperliquid trader, as the perps directory stores it (`TrackedTrader.externalId`). */
export type SubjectKey = `hl:0x${string}`;
export const subjectKeyOf = (address: string): SubjectKey => `hl:${address.toLowerCase()}` as SubjectKey;
export const isSubjectKey = (value: string): value is SubjectKey => /^hl:0x[0-9a-f]{40}$/.test(value);

/**
 * The coins a trader can be measured against (trader vs BTC/SOL). A coin is a subject with
 * the key `px:<coin>`; its price is Hyperliquid's oracle price, the validators' weighted median of the coin's spot price
 * on the major exchanges (result.ts `oraclePriceOf`).
 */
export const PREDICT_ASSETS = ["BTC", "SOL"] as const;
export type PredictAsset = (typeof PREDICT_ASSETS)[number];
export type AssetKey = `px:${PredictAsset}`;
export const assetKeyOf = (asset: PredictAsset): AssetKey => `px:${asset}`;
export const isAssetKey = (value: string): value is AssetKey => value === "px:BTC" || value === "px:SOL";
/** Any subject a market measures: a trader or a coin. */
export type MarketSubjectKey = SubjectKey | AssetKey;
export const isMarketSubjectKey = (value: string): value is MarketSubjectKey => isSubjectKey(value) || isAssetKey(value);
/** The coin's mark, served by PNL (public/logos/tickers). */
export const ASSET_FACES: Record<PredictAsset, string> = { BTC: "/logos/tickers/BTC.png", SOL: "/logos/tickers/SOL.png" };

export interface PredictTraderSubject {
  kind: "trader";
  key: SubjectKey;
  /** The name PNL shows for this trader. */
  name: string;
  /** The X handle, without "@", when the directory knows it. */
  handle: string | null;
  /** A picture PNL serves, or null (the screen draws its own placeholder). */
  face: string | null;
  /** The trader's PNL page, e.g. "/live/<handle>", or null. */
  page: string | null;
}

/** A coin a trader is measured against: the same fields as a trader, so every screen draws either the same way. */
export interface PredictAssetSubject {
  kind: "asset";
  key: AssetKey;
  /** The coin's ticker, e.g. "BTC". */
  name: PredictAsset;
  handle: null;
  /** The coin's mark (`ASSET_FACES`). */
  face: string | null;
  page: null;
}

export type PredictSubject = PredictTraderSubject | PredictAssetSubject;

/**
 * THE MEASUREMENT, FROZEN WHEN THE MARKET OPENS. Both templates read Hyperliquid's `portfolio` answer, window
 * `perpAllTime`, the last point of its `pnlHistory`, at the start reading and at the end reading, and score the
 * change (open positions at their current price). Both subjects are read in the same minute. Hyperliquid's
 * `perpDay` window is never used: stage 0 found it starts at a different fixed moment per trader and runs 24.6 to
 * 26.1 hours. The values are kept as Hyperliquid wrote them (text), compared as exact decimals.
 */
export interface PredictRules {
  version: 1;
  /** `hyperliquid.portfolio` (threshold, head_to_head, versus_asset, field). `hyperliquid.fills` (liquidation: the start
   *  reading is the account's `clearinghouseState`, the end reading every `userFillsByTime` fill of the window).
   *  `hyperliquid.candles` (price_touch: the start reading is the oracle price, the end reading the window's five-minute
   *  `candleSnapshot` bars). */
  source: "hyperliquid.portfolio" | "hyperliquid.fills" | "hyperliquid.candles";
  /** `perpAllTime` (head_to_head, threshold, field). `allTime`, the whole account, spot and perps (versus_asset): its PnL
   *  is the one whose change, with the account value's, accounts for every deposit and withdrawal to the cent (checked
   *  on 16 traders before this market type opened); the perps-only window does not for the traders who keep their
   *  margin in spot. `fills` (liquidation), `candles5m` (price_touch). */
  window: "perpAllTime" | "allTime" | "fills" | "candles5m";
  /** `change`: the PnL change in US dollars. `return`: the account's return (versus_asset, `return_gt_asset`).
   *  `liquidations`: how many liquidation orders hit the position (liquidation). `extreme`: the highest high (up) or the
   *  lowest low (down) of the window's candles (price_touch). */
  measure: "change" | "return" | "liquidations" | "extreme";
  /** head_to_head: subject A's change is greater than subject B's. threshold: the one subject's change is greater
   *  than `threshold` (US dollars as text, "0" for "ends up"). versus_asset: the trader's account return is greater
   *  than the coin's price return: return = PnL change ÷ (the account value at the start + half the money moved in or
   *  out over the window), the simple Dietz return, so a deposit is never counted as profit; an account that held no
   *  money over the window does not beat the coin. */
  /** field (`pick_gt_field`): YES if the pick's change is greater than every other subject's; a tie at the top pays NO
   *  to every option. liquidation (`liquidated`): YES if one or more liquidation orders hit the position. price_touch
   *  (`touches`): YES if the window's extreme reaches the level (at or beyond it). */
  comparator: "a_gt_b" | "gt_threshold" | "return_gt_asset" | "pick_gt_field" | "liquidated" | "touches";
  threshold: string | null;
  /** versus_asset: where the coin's price comes from: Hyperliquid's oracle price (`oraclePx` of `metaAndAssetCtxs`),
   *  read in the same minute as the trader. price_touch: the same oracle price is its start reading. */
  priceSource?: "hyperliquid.oracle";
  /** A tie pays NO. */
  tie: "no";
  /** Minutes between the start reading and the end reading: 1440 for a 24h market, 15 for a round; the new types take
   *  60, 240, 1440 or 10080 (a week). */
  windowMinutes: number;
  /** A late reading is retried for this long; after that the market is void. */
  lateReadingMinutes: 120;
  /** `USD` for a PnL change; `return` for versus_asset; `liquidations` for liquidation; `price` for price_touch (US
   *  dollars per coin). */
  unit: "USD" | "return" | "liquidations" | "price";
  /** The sentence the ticket and the market page show, word for word. */
  sentence: string;
  /** field: the subject key this option is about (one of `subjects`). */
  pick?: SubjectKey;
  /** field: where the field comes from, in words, e.g. "pump.fun's top 5 perps traders"; null when the operator named none. */
  board?: string | null;
  /** field: the pick was #1 of `board` when the market opened ("will X stay #1"). */
  leader?: boolean;
  /** field: the options this market is one of. Every option of a group shares its subjects, times and readings. */
  group?: { key: string; title: string };
  /** liquidation: the Hyperliquid coin of the position, e.g. "BTC". */
  coin?: string;
  /** liquidation: the side of the position that would be liquidated. */
  side?: "long" | "short";
  /** price_touch: the price level in US dollars, as text ("37000"). */
  level?: string;
  /** price_touch: `up` (at or above the level) or `down` (at or below it). */
  direction?: "up" | "down";
  /** price_touch: the coin whose Hyperliquid perp is measured. */
  asset?: PredictAsset;
}

/** A group's key: the slug alphabet, 3 to 64. */
export const GROUP_KEY = /^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/;

/** The group a market's frozen rules name, or null for anything else (no group, a malformed one). Pure, client-safe. */
export function groupOf(rules: unknown): { key: string; title: string } | null {
  if (rules === null || typeof rules !== "object" || Array.isArray(rules)) return null;
  const group = (rules as Record<string, unknown>).group;
  if (group === null || typeof group !== "object" || Array.isArray(group)) return null;
  const { key, title } = group as Record<string, unknown>;
  return typeof key === "string" && GROUP_KEY.test(key) && typeof title === "string" && title.trim() !== "" && title.length <= 120 ? { key, title } : null;
}

/** One stored reading of one subject. `provisional` readings are interim, never odds and never a result. A liquidation
 *  market's start reading is the position's signed size (long positive, "0" for none) and its end reading the number of
 *  liquidation orders that hit it; a price_touch market's end reading is the window's highest high (up) or lowest low
 *  (down). */
export interface PredictReading {
  subject: MarketSubjectKey;
  role: "start" | "interim" | "end";
  /** When Hyperliquid's own last point was written (its time, not ours). A coin's oracle price carries no time of its
   *  own (Hyperliquid publishes it every few seconds): PNL's read is its time. */
  sourceAt: string;
  /** When PNL read it. */
  readAt: string;
  /** A trader: the PnL of the rules' window in US dollars (all-time perps; the whole account's for versus_asset). A
   *  coin: its oracle price in US dollars. As Hyperliquid wrote it. */
  value: string;
  /** versus_asset, a trader: the account value in US dollars read with the PnL (the same answer), as Hyperliquid wrote
   *  it. */
  equity?: string;
  /** sha256 of the raw answer PNL stored, hex. */
  sha256: string;
  evidenceId: string;
  provisional: boolean;
}

export interface PredictResult {
  side: PredictSide;
  decidedAt: string;
  /** The decision row's evidence version: the same evidence always gives the same decision. */
  evidenceVersion: number;
  /** Each subject's start, end and change, US dollars as text (a coin: its price). versus_asset adds each subject's
   *  return as a fraction ("0.0512" = 5.12%), rounded down to 8 places for showing; the side was decided exactly.
   *  field: every subject's row, the pick's among them. liquidation: start = the position's signed size at the start,
   *  end = change = the number of liquidation orders. price_touch: start = the oracle price at the start, end = the
   *  window's extreme, change = their difference. */
  values: { subject: MarketSubjectKey; start: string; end: string; change: string; return?: string }[];
  /** The resolve transaction on Devnet, once sent and finalized. */
  signature: string | null;
}

export interface PredictChainIds {
  programId: typeof PREDICT_PROGRAM_ID;
  /** The market account (the engine's PDA of the numeric id). */
  market: string;
  /** The engine's numeric market id, as text. */
  marketId: string;
  yesMint: string;
  noMint: string;
  collateralMint: typeof TEST_USDC_MINT;
}

// ---------------------------------------------------------------------------------------------------------------
// What a screen draws
// ---------------------------------------------------------------------------------------------------------------

export interface PredictMarketView {
  /** PNL's id, stable everywhere (rows, profile, chart, Home, cards, events). */
  id: string;
  slug: string;
  category: PredictCategory;
  template: PredictTemplate;
  /** A 15-minute round (rotating, curated pairs). */
  round: boolean;
  question: string;
  yesLabel: string;
  noLabel: string;
  subjects: PredictSubject[];
  rules: PredictRules;
  /** The options this market is one of (a field's: "who earns the most"), or null. Every option of a group is its own
   *  market with its own `rules.pick`; they share `group.key`, and the hub folds them into one. Null for every market of
   *  the other templates. */
  group: { key: string; title: string } | null;
  /** The traders who share the trader pool, frozen when the market opened (keys of `subjects`). */
  beneficiaries: SubjectKey[];
  /** Picks open. */
  opensAt: string;
  /** Picks close. */
  closesAt: string;
  /** The start reading (at or after `closesAt`). */
  measureFrom: string;
  /** The end reading. */
  observesAt: string;
  /** The earliest moment PNL may settle. */
  resolvesAfter: string;
  status: PredictStatus;
  network: PredictNetwork;
  chain: PredictChainIds | null;
  /** YES probability from the engine's reserves (0..1) and when it was read; null before the market is on chain. */
  price: { yes: number; readAt: string } | null;
  /** Readings so far, interim ones marked provisional. */
  readings: PredictReading[];
  result: PredictResult | null;
  /** Set on local fixtures only; the screen prints it. */
  fixture?: true;
}

/** One entry of the batched index that boards, profile, chart and Home read (one read, never one per row). */
export interface PredictIndexEntry {
  id: string;
  slug: string;
  status: PredictStatus;
  question: string;
  closesAt: string;
}

export interface PredictIndex {
  readAt: string;
  /** Open and recently settled markets by trader key. A key that is absent has no market: no Predict action. */
  byTrader: Partial<Record<SubjectKey, PredictIndexEntry[]>>;
  /** Markets declared against an instrument (e.g. "BTC"); empty until a market declares one. */
  byInstrument: Partial<Record<string, PredictIndexEntry[]>>;
  fixture?: true;
}

/** A BUY quote: test dollars in, shares of `side` out. */
export interface PredictQuote {
  /** Always "buy" on the wire (the server sets it). Optional in the type only so a quote typed before sells existed
   *  (the sample ticket's) still types; read `action === "sell"` to tell a sell quote apart. */
  action?: "buy";
  market: string;
  side: PredictSide;
  /** Test dollars in, micro-units. */
  amountIn: string;
  /** YES or NO tokens out, micro-units (a winning token pays one test dollar). */
  tokensOut: string;
  /** The engine's 2% on the dollar leg, micro-units. */
  fee: string;
  priceBefore: number;
  priceAfter: number;
  /** Price impact in basis points. */
  impactBps: number;
  /** The fewest tokens the build accepts; the transaction fails below it. */
  minOut: string;
  /** The most this pick can lose: everything paid in. */
  maxLoss: string;
  /** The network fee, in lamports (two signatures). PNL's fund wallet pays it, never the visitor (stage 0). The first
   *  pick a wallet makes in a market also opens its two outcome accounts: PNL pays that rent too, unless the wallet
   *  holds the SOL itself (trade.ts). */
  networkCost: { lamports: number; paidBy: "pnl" };
  /** Until when this quote holds. */
  expiresAt: string;
}

/**
 * A SELL quote: shares of `side` back to the market for test dollars, while picks are open. The engine's 2% comes off
 * the dollars the curve pays out; PNL's fund wallet pays the network fee, and never any account rent for a sell.
 */
export interface PredictSellQuote {
  action: "sell";
  market: string;
  side: PredictSide;
  /** Shares of `side` sold, micro-units. */
  sharesIn: string;
  /** Test dollars out after the engine's 2%, micro-units. */
  dollarsOut: string;
  /** The engine's 2% on the dollars the curve pays out, micro-units. */
  fee: string;
  /** The sold side's price before and after. */
  priceBefore: number;
  priceAfter: number;
  /** Price impact on the sold side, in basis points. */
  impactBps: number;
  /** The fewest test dollars the build accepts; the transaction fails below it. */
  minOut: string;
  networkCost: { lamports: number; paidBy: "pnl" };
  expiresAt: string;
}

export type PredictPositionStatus = "open" | "claimable" | "claimed" | "lost";

export interface PredictPosition {
  market: string;
  slug: string;
  question: string;
  side: PredictSide;
  /** Tokens held, micro-units. */
  tokens: string;
  /** Test dollars paid in, micro-units (booked trades only); a booked sell lowers it in proportion to the shares sold. */
  cost: string;
  status: PredictPositionStatus;
  /** Test dollars a claim pays now, micro-units ("0" unless claimable). */
  claimable: string;
  /** Test dollars the booked claim paid, micro-units, from its own finalized balances. Claimed positions only. */
  received?: string;
}

// ---------------------------------------------------------------------------------------------------------------
// The six trade calls: POST /api/v2/predict/{fund,quote,build,send,status,positions}. No sign-in; any wallet,
// demo or own. Each body is strict: an unknown field is a 400.
// ---------------------------------------------------------------------------------------------------------------

const address = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, "a Solana address");
const micro = z.string().regex(/^[1-9][0-9]{0,15}$/, "whole micro-units");
const marketId = z.string().regex(/^[a-z0-9-]{1,64}$/, "a market id");
const signature = z.string().regex(/^[1-9A-HJ-NP-Za-km-z]{64,90}$/, "a transaction signature");
const base64Tx = z.string().max(2_048).regex(/^[A-Za-z0-9+/]+={0,2}$/, "base64");
const tag = z.string().regex(/^[A-Za-z0-9_-]{43}$/, "the tag the build answered");
const walletKind = z.enum(["demo", "own"]);
const side = z.enum(["yes", "no"]);
/** A sharer's code from a link (share-code.ts shape). */
const refCode = z.string().regex(/^[A-Za-z0-9_-]{4,64}$/, "a share code");

export const fundRequest = z.strictObject({ wallet: address, walletKind, turnstile: z.string().min(1).max(4_096) });
export type FundRequest = z.infer<typeof fundRequest>;
export interface FundAnswer {
  state: "sent" | "already_funded";
  /** Where the test dollars came from: the engine team's faucet first, PNL's fund wallet only when it refused. */
  source: "faucet" | "pnl" | null;
  /** Micro-units sent ("0" for already_funded). */
  amount: string;
  signature: string | null;
}

/** `action` "buy" (the default): `amount` is test dollars in. "sell": `amount` is SHARES of `side` to sell. */
export const quoteRequest = z.strictObject({ market: marketId, side, amount: micro, action: z.enum(["buy", "sell"]).optional() });
export type QuoteRequest = z.infer<typeof quoteRequest>;
export type QuoteAnswer = PredictQuote | PredictSellQuote;

export const buildRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("buy"), market: marketId, side, amount: micro, minOut: micro, wallet: address, walletKind, ref: refCode.optional() }),
  /** `amount`: shares of `side` to sell; `minOut`: the fewest test dollars accepted (the sell quote's). */
  z.strictObject({ action: z.literal("sell"), market: marketId, side, amount: micro, minOut: micro, wallet: address, walletKind }),
  z.strictObject({ action: z.literal("claim"), market: marketId, wallet: address, walletKind }),
]);
export type BuildRequest = z.infer<typeof buildRequest>;
export interface BuildAnswer {
  /** The unsigned transaction, base64. The wallet signs it as it is; any change kills the tag. */
  transaction: string;
  tag: string;
  /** `send` refuses once the chain has passed this height (about a minute). */
  lastValidBlockHeight: number;
  /** The network the bytes were built for, and the genesis hash the node that gave their blockhash answered (wall.ts
   *  `walledGenesis`). Always Devnet's: the ticket signs nothing else. */
  network: PredictNetwork;
  genesisHash: string;
  /** The quote this build carries (buy and sell; null for a claim). */
  quote: PredictQuote | PredictSellQuote | null;
}

export const sendRequest = z.strictObject({ transaction: base64Tx, tag });
export type SendRequest = z.infer<typeof sendRequest>;
export interface SendAnswer {
  signature: string;
  state: "pending";
}

export const statusRequest = z.strictObject({ signature });
export type StatusRequest = z.infer<typeof statusRequest>;
export interface StatusAnswer {
  /** `booked`: finalized and booked once (a pick, a sell or a claim). `failed`: landed and failed, or expired unlanded.
   *  `pending`: not final yet; the ticket keeps asking and resumes after a reload. */
  state: "pending" | "booked" | "failed";
  kind: "buy" | "sell" | "claim" | null;
  /** Booked: the wallet's position on the traded side now (for a sell sold to zero, null). */
  position: PredictPosition | null;
}

export const positionsRequest = z.strictObject({ wallet: address });
export type PositionsRequest = z.infer<typeof positionsRequest>;
export interface PositionsAnswer {
  positions: PredictPosition[];
}

/**
 * Every refusal a trade call can give, with the sentence the ticket shows (B may word its own, keeping the
 * meaning). The status and the retry are the route's; the code is stable.
 */
export const PREDICT_ERRORS = {
  switched_off: "Predict is not open right now.",
  cross_site: "This request did not come from PNL.",
  rate_limited: "Too many tries. Wait a moment and try again.",
  invalid_request: "That request is not one PNL understands.",
  not_devnet: "This would leave Devnet test funds. PNL refused it.",
  market_not_found: "No such market.",
  market_not_open: "Picks are closed for this market.",
  amount_too_small: "That amount is too small to trade.",
  amount_too_large: "That amount is more than this market takes in one pick.",
  not_enough_funds: "This wallet does not hold enough test dollars for this pick. Get test funds first.",
  price_moved: "The price moved since your quote. Check the new quote.",
  expired: "This transaction waited too long. Build it again.",
  not_prepared_here: "PNL did not build this transaction, so it will not send it.",
  wrong_wallet: "This transaction belongs to another wallet.",
  not_signed: "The wallet did not sign this transaction.",
  refused_by_network: "The network refused this transaction. Nothing was taken.",
  unanswered: "The network did not answer. Your pick may still land; PNL keeps checking.",
  already_funded: "This wallet already holds enough test funds.",
  funding_closed: "Test funds are paused for now.",
  human_check_failed: "The check did not pass. Try again.",
  nothing_to_claim: "Nothing to claim in this market.",
  not_resolved: "This market has no result yet.",
  pick_limit: "PNL pays for a wallet's first pick in a market, and that allowance is used up for now. A wallet that holds a little Devnet SOL can still pick.",
  picks_paused: "Picks are paused for now. Claims still work.",
  in_flight: "Your last pick in this market is still on its way. Wait for it, then pick again.",
  // The ticket answers this one with the fund call (its human check), then builds again: PNL pays a pick's network
  // fee only for a wallet that passed that check in the last seven days.
  check_needed: "Confirm you are human once for this wallet, then pick again.",
  claim_needs_sol: "This claim has to open token accounts again, and PNL already paid for this wallet's accounts in this market. A wallet that holds a little Devnet SOL can claim.",
  not_enough_shares: "This wallet does not hold that many shares to sell here.",
  sell_needs_sol: "This sale has to open a token account again. A wallet that holds a little Devnet SOL can sell.",
} as const;
export type PredictErrorCode = keyof typeof PREDICT_ERRORS;

// ---------------------------------------------------------------------------------------------------------------
// Events: eight, with stable event IDs. Every one carries the market's id and the wallet kind
// where there is one. `prediction_confirmed` fires only on a booked trade; `card_shared` is a share, never a visit.
// ---------------------------------------------------------------------------------------------------------------

export const PREDICT_EVENTS = [
  "battle_viewed",
  "trader_followed",
  "prediction_confirmed",
  "result_viewed",
  "card_shared",
  "referred_user_activated",
  "claim_confirmed",
  "creator_paid",
] as const;
export type PredictEvent = (typeof PREDICT_EVENTS)[number];

// ---------------------------------------------------------------------------------------------------------------
// Small helpers both sides use
// ---------------------------------------------------------------------------------------------------------------

/** Micro-units as test dollars for display ("12.5"), exact, no float. */
export function dollarsOf(microUnits: string | bigint): string {
  const value = typeof microUnits === "bigint" ? microUnits : BigInt(microUnits);
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / MICRO_PER_DOLLAR;
  const fraction = (abs % MICRO_PER_DOLLAR).toString().padStart(6, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

/** Test dollars typed by a person ("12.5") as micro-units, or null when it is not an amount. */
export function microOf(dollars: string): bigint | null {
  const match = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(dollars.trim());
  if (match === null) return null;
  return BigInt(match[1]!) * MICRO_PER_DOLLAR + BigInt((match[2] ?? "").padEnd(6, "0") || "0");
}
