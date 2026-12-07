import "server-only";

import { createHash, randomBytes } from "node:crypto";

import { deriveMarketPda } from "@pm-amm/sdk";
import { getAssociatedTokenAddressSync, unpackAccount } from "@solana/spl-token";
import { LAMPORTS_PER_SOL, type Connection, type PublicKey } from "@solana/web3.js";
import bs58 from "bs58";
import { z } from "zod";

import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { log } from "@/lib/observability/log";
import { ASSET_FACES, assetKeyOf, GROUP_KEY, groupOf, isSubjectKey, MICRO_PER_DOLLAR, PREDICT_ASSETS, PREDICT_CATEGORY_IDS, type PredictAsset, type PredictRules, type PredictSubject, type SubjectKey } from "@/lib/predict/contract";

import { COLLATERAL, compile, createMarketInstructions, MAX_MARKET_ID, pendingResiduals, PROGRAM, readMarket, readSeedHolding, reclaimInstructions, resolveInstructions, type ReclaimStep } from "./engine";
import { predictKey } from "./port/keys";
import { predictPartOn } from "./port/switches";
import { broadcast, readSignature, type BroadcastAnswer } from "./relay";
import { completeObservationsOf, DECISION_OBSERVATIONS, decisionOf, FIELD_MAX, HL_COIN, readingComplete, readingDeadlineOf, subjectKeysOf, type Decision } from "./result";
import { withDevnet } from "./wall";

/**
 * THE OPERATOR'S HAND ON PREDICT: drafting a market from a template, then opening it on Devnet, behind the app's
 * guarded operator routes (not in this repository). Every chain action is a preview first and a
 * confirmation with the preview's digest and a case reference second, audited in PredictOperatorAction; nothing here
 * answers an anonymous request, and only the authority key signs.
 *
 *   draft   a PredictMarket row (status `draft`, never public): the frozen rules, the four times, the engine's id
 *           drawn and the market's address derived BEFORE anything is sent, so the address is known whatever happens
 *   open    no create yet: build the create-and-seed transaction, sign it with the authority, STORE the bytes and
 *           signature, then send the same bytes node by node. A create already stored: a finalized read decides; landed
 *           lists the market (`open`, with its mints from the chain), expired or failed clears it for a fresh build
 *   void    a market whose result cannot be read stays unresolved and is not paid out (its seed comes back separately);
 *           never while picks are open, and only by the frozen rule: a reading still missing two hours past its time
 *   settle  both readings stored (result.ts): the decision from stored evidence only, then the resolve signed by the
 *           authority, STORED with the decision, and sent; a stored resolve is decided by a finalized read like a
 *           create; a market the chain already shows resolved is recorded, never resolved twice. Behind the switch's
 *           word `resolve` and the operator's go (a 24h market settles only on the operator's confirmation)
 *   reclaim the seed back to the authority once picks are closed, one step per confirmation, each built from what the
 *           chain shows: withdraw the LP shares, claim an open position's excess, redeem matched YES+NO pairs, and after
 *           the result claim the winning side (engine.ts reclaimInstructions); the seed is recorded as taken back only
 *           when none of that is left. Its signature is audited BEFORE it leaves, and no new step is built while the
 *           last one may still land. The authority signs a step only behind the switch's word `resolve` (with
 *           `worker`), like a settle; recording needs no signature and no word
 */

const DOLLAR = MICRO_PER_DOLLAR;
const MINUTE_MS = 60_000;
/** The engine refuses a market ending less than five minutes after its creation by the chain's clock (stage 0: 300 s
 *  refused, 360 s taken): a create is built only while six minutes or more remain before picks close. */
export const MIN_LEAD_MS = 6 * MINUTE_MS;
/** What the authority must hold in SOL to create (stage 0 measured 0.028 per market; the rest is headroom). */
const MIN_AUTHORITY_LAMPORTS = BigInt(Math.round(0.05 * LAMPORTS_PER_SOL));
const ata = (mint: PublicKey, owner: PublicKey): PublicKey => getAssociatedTokenAddressSync(mint, owner, true);

export class PredictOperatorError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "PredictOperatorError";
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Drafting
// ---------------------------------------------------------------------------------------------------------------

const FACE_HOSTS = /^https:\/\/(?:pbs\.twimg\.com|socialimages\.pump\.fun|pump\.mypinata\.cloud)\/[A-Za-z0-9/_.?=&%-]+$/;
const subjectInput = z.strictObject({
  key: z.string().refine((value) => isSubjectKey(value), "a trader key hl:0x… in lowercase"),
  name: z.string().trim().min(1).max(48),
  handle: z.string().regex(/^[A-Za-z0-9_]{1,15}$/).nullable(),
  /** A picture PNL serves (a path on its own origin), or the trader's picture exactly as the perps board shows it
   *  (never initials where the board has a face): https on the three hosts the board's avatarUrl comes
   *  from, X (pbs.twimg.com) and pump.fun's profile images (socialimages.pump.fun, pump.mypinata.cloud); or null. */
  face: z
    .string()
    .max(300)
    .refine((value) => /^\/[A-Za-z0-9/_.?=&%-]*$/.test(value) || FACE_HOSTS.test(value), "a path on PNL or an https picture on pbs.twimg.com, socialimages.pump.fun or pump.mypinata.cloud")
    .nullable(),
  page: z.string().max(200).regex(/^\/[A-Za-z0-9/_-]*$/).nullable(),
});

/** The windows the new market types measure: an hour, four hours, a day, a week. */
const NEW_WINDOWS = [60, 240, 1440, 10080] as const;
const NEW_TEMPLATES = ["field", "liquidation", "price_touch"] as const;

export const draftSpec = z
  .strictObject({
    slug: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}[a-z0-9]$/, "lowercase letters, digits and dashes, 3 to 64"),
    category: z.enum(PREDICT_CATEGORY_IDS),
    /** versus_asset: one trader against the coin named in `instrument` (BTC or SOL). field: one option of two to five
     *  traders (`pick`). liquidation: one trader's `coin` `side` position. price_touch: no trader; the coin is
     *  `instrument`, the level `level`, the way `direction`. */
    template: z.enum(["head_to_head", "threshold", "versus_asset", "field", "liquidation", "price_touch"]),
    round: z.boolean(),
    subjects: z.array(subjectInput).max(FIELD_MAX),
    opensAt: z.iso.datetime({ offset: true }),
    /** How long picks stay open: six minutes at least (the engine's floor) to a day. */
    pickMinutes: z.number().int().min(6).max(24 * 60),
    /** 1440 for a 24h market, 15 for a round; the new types 60, 240, 1440 or 10080 (a week). */
    windowMinutes: z.union([z.literal(15), z.literal(NEW_WINDOWS[0]), z.literal(NEW_WINDOWS[1]), z.literal(NEW_WINDOWS[2]), z.literal(NEW_WINDOWS[3])]),
    /** threshold only: US dollars as text ("0" = "ends up"). */
    threshold: z.string().regex(/^-?\d{1,12}(\.\d{1,6})?$/).nullable(),
    seedDollars: z.number().int().min(10).max(1_000),
    instrument: z.string().regex(/^[A-Z0-9]{2,12}$/).nullable(),
    /** field: the trader this option is about (one of `subjects`). */
    pick: z.string().refine((value) => isSubjectKey(value), "a trader key hl:0x… in lowercase").nullable().optional(),
    /** field: the options this market is one of; every option of a group is drafted with the same subjects and times. */
    group: z.strictObject({ key: z.string().regex(GROUP_KEY, "lowercase letters, digits and dashes, 3 to 64"), title: z.string().trim().min(3).max(80) }).nullable().optional(),
    /** field: where the field comes from, in words ("pump.fun's top 5 perps traders"). */
    board: z.string().trim().min(3).max(60).nullable().optional(),
    /** field: the pick is #1 of `board` now ("will X stay #1"); the pick must then be the first subject. */
    leader: z.boolean().optional(),
    /** liquidation: the Hyperliquid coin and the side of the position. */
    coin: z.string().regex(HL_COIN, "a Hyperliquid coin such as BTC").nullable().optional(),
    side: z.enum(["long", "short"]).nullable().optional(),
    /** price_touch: the level in US dollars, and the way it is reached. */
    level: z.string().regex(/^\d{1,9}(\.\d{1,6})?$/).refine((value) => /[1-9]/.test(value), "a positive price").nullable().optional(),
    direction: z.enum(["up", "down"]).nullable().optional(),
    /** The YES chance the market opens at, in basis points (the engine takes 100 to 9,900). A field option opens at one in
     *  N unless set; a liquidation or a price_touch must name its own (50% is wrong for either); the older types 50%. */
    startChanceBps: z.number().int().min(100).max(9_900).nullable().optional(),
  })
  .superRefine((spec, ctx) => {
    const keys = spec.subjects.map((subject) => subject.key);
    const issue = (message: string) => ctx.addIssue({ code: "custom", message });
    const fresh = (NEW_TEMPLATES as readonly string[]).includes(spec.template);
    if (spec.template === "head_to_head" && (keys.length !== 2 || keys[0] === keys[1] || spec.threshold !== null)) issue("head_to_head takes two different traders and no threshold");
    if (spec.template === "threshold" && (keys.length !== 1 || spec.threshold === null)) issue("threshold takes one trader and a threshold");
    if (spec.template === "versus_asset" && (keys.length !== 1 || spec.threshold !== null || !(PREDICT_ASSETS as readonly string[]).includes(spec.instrument ?? ""))) issue(`versus_asset takes one trader, no threshold, and the coin as instrument (${PREDICT_ASSETS.join(" or ")})`);
    if (!fresh && spec.round !== (spec.windowMinutes === 15)) issue("a round measures 15 minutes; any other market 24 hours");
    if (!fresh && spec.windowMinutes !== 15 && spec.windowMinutes !== 1440) issue("this template measures 15 minutes (a round) or 24 hours");
    if (fresh && (spec.round || spec.windowMinutes === 15)) issue(`${spec.template} is never a round: it measures 60, 240, 1440 or 10080 minutes`);
    if (fresh && spec.threshold !== null) issue(`${spec.template} takes no threshold`);
    // Each template's own terms, and none of another's.
    const used = { field: ["pick", "group", "board", "leader"], liquidation: ["coin", "side"], price_touch: ["level", "direction"] } as Record<string, string[]>;
    for (const name of ["pick", "group", "board", "leader", "coin", "side", "level", "direction"] as const) {
      const value = spec[name];
      const set = value !== undefined && value !== null && value !== false;
      if (set && !(used[spec.template] ?? []).includes(name)) issue(`${name} belongs to another template than ${spec.template}`);
    }
    if (spec.template === "field") {
      if (keys.length < 2 || new Set(keys).size !== keys.length) issue(`field takes two to ${FIELD_MAX} different traders`);
      if (spec.pick == null || !keys.includes(spec.pick)) issue("field takes the option's trader as pick, one of its subjects");
      if (spec.instrument !== null) issue("field takes no instrument");
      if (spec.leader === true && (spec.board == null || keys[0] !== spec.pick)) issue("a leader option names its board and lists the pick first");
    }
    if (spec.template === "liquidation") {
      if (keys.length !== 1) issue("liquidation takes one trader");
      if (spec.coin == null || spec.side == null) issue("liquidation takes the coin and the side of the position");
      if (spec.instrument !== null && spec.instrument !== spec.coin) issue("liquidation's instrument, when set, is its coin");
      if (spec.startChanceBps == null) issue("liquidation names its starting chance (startChanceBps): 50% is wrong for a liquidation");
    }
    if (spec.template === "price_touch") {
      if (keys.length !== 0) issue("price_touch takes no trader");
      if (!(PREDICT_ASSETS as readonly string[]).includes(spec.instrument ?? "")) issue(`price_touch takes the coin as instrument (${PREDICT_ASSETS.join(" or ")})`);
      if (spec.level == null || spec.direction == null) issue("price_touch takes the level and the direction");
      if (spec.startChanceBps == null) issue("price_touch names its starting chance (startChanceBps)");
      // The window is whole five-minute candles: picks close on a five-minute mark.
      if ((Date.parse(spec.opensAt) + spec.pickMinutes * MINUTE_MS) % (5 * MINUTE_MS) !== 0) issue("price_touch closes its picks on a five-minute mark (UTC)");
    }
    if (!fresh && keys.length === 0) issue(`${spec.template} takes a trader`);
  });
export type DraftSpec = z.infer<typeof draftSpec>;

/** The YES chance a spec opens at: its own, else one in N for a field option, else 50%. */
export function startChanceOf(spec: Pick<DraftSpec, "template" | "subjects" | "startChanceBps">): number {
  if (spec.startChanceBps != null) return spec.startChanceBps;
  if (spec.template === "field" && spec.subjects.length > 0) return Math.max(100, Math.floor(10_000 / spec.subjects.length));
  return 5_000;
}

/** "4 Dec 2026 15:00 UTC": one fixed, unambiguous form for the frozen sentence. */
export function utcText(at: Date): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${at.getUTCDate()} ${months[at.getUTCMonth()]} ${at.getUTCFullYear()} ${pad(at.getUTCHours())}:${pad(at.getUTCMinutes())} UTC`;
}

/** The question, the labels and the frozen rules of a spec. Pure, so every sentence is pinned by a test. */
export function wordsOf(spec: DraftSpec, times: { measureFrom: Date; observesAt: Date }): { question: string; yesLabel: string; noLabel: string; rules: PredictRules } {
  const [a, b] = spec.subjects;
  const from = utcText(times.measureFrom);
  const to = utcText(times.observesAt);
  if (spec.template === "field") return fieldWords(spec, spanText(spec.windowMinutes), from, to);
  if (spec.template === "liquidation") return liquidationWords(spec, spanText(spec.windowMinutes), from, to);
  if (spec.template === "price_touch") return touchWords(spec, spanText(spec.windowMinutes), from, to);
  const span = spec.windowMinutes === 15 ? "15 minutes" : "24 hours";
  if (spec.template === "versus_asset") return versusAssetWords(a!.name, spec.instrument as PredictAsset, span, from, to, spec.windowMinutes);
  const headToHead = spec.template === "head_to_head";
  const question = headToHead
    ? `Who earns more on Hyperliquid in the ${span} after picks close: ${a!.name} or ${b!.name}?`
    : spec.threshold === "0"
      ? `Will ${a!.name} finish the ${span} after picks close in profit on Hyperliquid?`
      : `Will ${a!.name} earn more than $${spec.threshold} on Hyperliquid in the ${span} after picks close?`;
  const yesIf = headToHead ? `${a!.name}'s change is greater than ${b!.name}'s` : `${a!.name}'s change is greater than $${spec.threshold}`;
  const sentence =
    `PNL reads ${headToHead ? "each trader's" : `${a!.name}'s`} all-time Hyperliquid perps PnL at ${from} and at ${to}` +
    `${headToHead ? ", both traders in the same minute" : ""}; open positions count at their current price. ` +
    `YES if ${yesIf}. A tie pays NO. If a reading is still missing two hours after ${to}, the market is void and nothing is paid out.`;
  return {
    question,
    yesLabel: "Yes",
    noLabel: "No",
    rules: {
      version: 1,
      source: "hyperliquid.portfolio",
      window: "perpAllTime",
      measure: "change",
      comparator: headToHead ? "a_gt_b" : "gt_threshold",
      threshold: headToHead ? null : spec.threshold,
      tie: "no",
      windowMinutes: spec.windowMinutes,
      lateReadingMinutes: 120,
      unit: "USD",
      sentence,
    },
  };
}

/**
 * Trader vs a coin (a perps trader vs BTC or SOL; a trader losing 2% beats BTC losing 7%). The
 * frozen sentence says the whole measurement: both sources, the return, the money moved, the tie, the late reading.
 */
function versusAssetWords(trader: string, coin: PredictAsset, span: string, from: string, to: string, windowMinutes: number): { question: string; yesLabel: string; noLabel: string; rules: PredictRules } {
  const sentence =
    `PNL reads ${trader}'s Hyperliquid account (its all-time PnL and its account value, spot and perps) and Hyperliquid's ${coin} oracle price ` +
    `(the weighted median of ${coin}'s spot price on the major exchanges) at ${from} and at ${to}, each time in the same minute. ` +
    `${trader}'s return is the PnL change divided by the account value at ${from} plus half the money moved in or out by ${to}, so a deposit never counts as profit; ` +
    `${coin}'s return is its price change divided by its price at ${from}. YES if ${trader}'s return is greater than ${coin}'s. ` +
    `A tie pays NO, and so does an account that held no money over the window. If a reading is still missing two hours after ${to}, the market is void and nothing is paid out.`;
  return {
    question: `Who gains more in the ${span} after picks close: ${trader}'s Hyperliquid account or ${coin}?`,
    yesLabel: "Yes",
    noLabel: "No",
    rules: {
      version: 1,
      source: "hyperliquid.portfolio",
      window: "allTime",
      measure: "return",
      comparator: "return_gt_asset",
      threshold: null,
      priceSource: "hyperliquid.oracle",
      tie: "no",
      windowMinutes,
      lateReadingMinutes: 120,
      unit: "return",
      sentence,
    },
  };
}

/** A window in words for the new types: "hour", "4 hours", "24 hours", "7 days" ("in the hour after picks close"). */
export function spanText(minutes: number): string {
  if (minutes === 60) return "hour";
  if (minutes === 10_080) return "7 days";
  return minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`;
}

/** A price level as people write it: "37000" -> "$37,000", "0.5" -> "$0.5". */
export function priceText(level: string): string {
  const [whole, part] = level.split(".");
  return `$${whole!.replace(/\B(?=(\d{3})+(?!\d))/g, ",")}${part === undefined ? "" : `.${part}`}`;
}

/** "A", "A and B", "A, B and C". */
const listText = (names: readonly string[]): string => (names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/**
 * One option of a field (who leads a board of two to five traders): YES if the pick earns the most of the field over
 * the window. The sentence says the tie, the shared
 * reading of the group and the late reading.
 */
function fieldWords(spec: DraftSpec, span: string, from: string, to: string): { question: string; yesLabel: string; noLabel: string; rules: PredictRules } {
  const pick = spec.subjects.find((subject) => subject.key === spec.pick)!;
  const n = spec.subjects.length;
  const board = spec.board ?? null;
  const question =
    spec.leader === true
      ? `Will ${pick.name} stay #1 on ${board}: earn the most of its top ${n} in the ${span} after picks close?`
      : board !== null
        ? `Will ${pick.name} earn the most of the top ${n} on ${board} in the ${span} after picks close?`
        : `Will ${pick.name} earn the most of these ${n} traders on Hyperliquid in the ${span} after picks close?`;
  const group = spec.group ?? null;
  const sentence =
    `PNL reads the all-time Hyperliquid perps PnL of ${listText(spec.subjects.map((subject) => subject.name))} at ${from} and at ${to}, all of them in the same minute; ` +
    `open positions count at their current price. YES if ${pick.name}'s change is greater than every other trader's. ` +
    `If two or more share the biggest change, nobody wins and every option of this field pays NO. ` +
    `${group === null ? "" : `Every option of "${group.title}" settles on these same readings, so at most one of them pays YES. `}` +
    `If a reading is still missing two hours after ${to}, the market is void and nothing is paid out.`;
  return {
    question,
    yesLabel: "Yes",
    noLabel: "No",
    rules: {
      version: 1,
      source: "hyperliquid.portfolio",
      window: "perpAllTime",
      measure: "change",
      comparator: "pick_gt_field",
      threshold: null,
      tie: "no",
      windowMinutes: spec.windowMinutes,
      lateReadingMinutes: 120,
      unit: "USD",
      sentence,
      pick: pick.key as SubjectKey,
      board,
      ...(spec.leader === true ? { leader: true } : {}),
      ...(group === null ? {} : { group: { key: group.key, title: group.title } }),
    },
  };
}

/** A liquidation: will this trader's position be liquidated in the window. */
function liquidationWords(spec: DraftSpec, span: string, from: string, to: string): { question: string; yesLabel: string; noLabel: string; rules: PredictRules } {
  const trader = spec.subjects[0]!.name;
  const coin = spec.coin!;
  const side = spec.side!;
  const sentence =
    `PNL reads ${trader}'s Hyperliquid account at ${from} (their ${coin} position) and, a minute or more after ${to}, every Hyperliquid fill of the account from ${from} to ${to}. ` +
    `YES if Hyperliquid liquidates any part of a ${coin} ${side} of ${trader}'s in that time, a partial liquidation included; NO otherwise, also when ${trader} closes or cuts the position themselves. ` +
    `If a reading is still missing two hours after ${to}, the market is void and nothing is paid out.`;
  return {
    question: `Will ${trader} get liquidated on their ${coin} ${side} in the ${span} after picks close?`,
    yesLabel: "Yes",
    noLabel: "No",
    rules: {
      version: 1,
      source: "hyperliquid.fills",
      window: "fills",
      measure: "liquidations",
      comparator: "liquidated",
      threshold: null,
      tie: "no",
      windowMinutes: spec.windowMinutes,
      lateReadingMinutes: 120,
      unit: "liquidations",
      sentence,
      coin,
      side,
    },
  };
}

/** A plain price market: will a coin trade at or beyond a level in the window. */
function touchWords(spec: DraftSpec, span: string, from: string, to: string): { question: string; yesLabel: string; noLabel: string; rules: PredictRules } {
  const asset = spec.instrument as PredictAsset;
  const level = spec.level!;
  const direction = spec.direction!;
  const price = priceText(level);
  const up = direction === "up";
  const sentence =
    `PNL reads Hyperliquid's ${asset} perpetual: its oracle price at ${from} and, a minute or more after ${to}, every five-minute candle from ${from} to ${to}. ` +
    `YES if ${asset} trades at ${price} or ${up ? "higher" : "lower"} in any of those candles (their ${up ? "highs" : "lows"}), on Hyperliquid's ${asset} perp, not any one spot exchange; NO otherwise. ` +
    `If the candles are still missing two hours after ${to}, the market is void and nothing is paid out.`;
  return {
    question: up ? `Will ${asset} hit ${price} in the ${span} after picks close?` : `Will ${asset} drop to ${price} in the ${span} after picks close?`,
    yesLabel: "Yes",
    noLabel: "No",
    rules: {
      version: 1,
      source: "hyperliquid.candles",
      window: "candles5m",
      measure: "extreme",
      comparator: "touches",
      threshold: null,
      priceSource: "hyperliquid.oracle",
      tie: "no",
      windowMinutes: spec.windowMinutes,
      lateReadingMinutes: 120,
      unit: "price",
      sentence,
      asset,
      level,
      direction,
    },
  };
}

/** The four times of a spec: picks close after `pickMinutes`, the start reading at the close, the end reading one
 *  window later, settling no earlier than the end reading. */
export function timesOf(spec: Pick<DraftSpec, "opensAt" | "pickMinutes" | "windowMinutes">) {
  const opensAt = new Date(spec.opensAt);
  const closesAt = new Date(opensAt.getTime() + spec.pickMinutes * MINUTE_MS);
  const measureFrom = closesAt;
  const observesAt = new Date(measureFrom.getTime() + spec.windowMinutes * MINUTE_MS);
  return { opensAt, closesAt, measureFrom, observesAt, resolvesAfter: observesAt };
}

const drawEngineId = (): bigint => {
  const n = BigInt(`0x${randomBytes(6).toString("hex")}`);
  return n === 0n || n > MAX_MARKET_ID ? 1n : n;
};

const isUniqueConflict = (error: unknown, field: string): boolean =>
  typeof error === "object" && error !== null && (error as { code?: unknown }).code === "P2002" && JSON.stringify((error as { meta?: unknown }).meta ?? "").includes(field);

export interface DraftAnswer {
  id: string;
  slug: string;
  engineMarketId: string;
  marketAddress: string;
  opensAt: string;
  closesAt: string;
  observesAt: string;
  question: string;
}

/**
 * A field option joins its group only on the group's terms: the same subjects in the same order, the same three times,
 * a pick no other option has, and no more options than traders. Every option already drafted, listed or settled counts.
 */
async function checkGroup(spec: DraftSpec, times: ReturnType<typeof timesOf>): Promise<void> {
  const key = spec.group!.key;
  const rows = await db().predictMarket.findMany({ where: { template: "field" }, select: { slug: true, rules: true, subjects: true, closesAt: true, measureFrom: true, observesAt: true } });
  const members = rows.filter((row) => groupOf(row.rules)?.key === key);
  const keys = spec.subjects.map((subject) => subject.key).join(",");
  const refuse = (message: string) => new PredictOperatorError(409, "group_mismatch", message);
  for (const member of members) {
    if (subjectKeysOf(member.subjects).join(",") !== keys) throw refuse(`Option ${member.slug} of this group has another field of traders (or another order).`);
    if (member.closesAt.getTime() !== times.closesAt.getTime() || member.measureFrom.getTime() !== times.measureFrom.getTime() || member.observesAt.getTime() !== times.observesAt.getTime()) throw refuse(`Option ${member.slug} of this group has other times.`);
    if (groupOf(member.rules)?.title !== spec.group!.title) throw refuse(`Option ${member.slug} of this group has another title.`);
    if ((member.rules as { pick?: unknown } | null)?.pick === spec.pick) throw refuse(`Option ${member.slug} is already about this trader.`);
  }
  if (members.length >= spec.subjects.length) throw refuse("Every trader of this field already has an option.");
}

/** A new draft. Refused while no authority key is set here, or once it is too late for the engine to take it. */
export async function draftMarket(spec: DraftSpec, actor: string, now: Date = new Date()): Promise<DraftAnswer> {
  const authority = predictKey("authority");
  if (authority === null) throw new PredictOperatorError(503, "no_authority", "No authority key is set on this server.");
  const times = timesOf(spec);
  if (times.opensAt.getTime() < now.getTime() - 5 * MINUTE_MS) throw new PredictOperatorError(400, "invalid_request", "Picks cannot open in the past.");
  if (times.closesAt.getTime() - now.getTime() < MIN_LEAD_MS) throw new PredictOperatorError(400, "invalid_request", "Picks must close six minutes or more from now: the engine refuses less.");
  const words = wordsOf(spec, times);
  const subjects: PredictSubject[] = spec.subjects.map((subject) => ({ kind: "trader", key: subject.key as SubjectKey, name: subject.name, handle: subject.handle, face: subject.face, page: subject.page }));
  // Trader vs a coin: the coin is the second subject, the NO side; it shares no trader pool. A price market: the coin is
  // its only subject.
  if (spec.template === "versus_asset" || spec.template === "price_touch") {
    const coin = spec.instrument as PredictAsset;
    subjects.push({ kind: "asset", key: assetKeyOf(coin), name: coin, handle: null, face: ASSET_FACES[coin], page: null });
  }
  if (spec.group != null) await checkGroup(spec, times);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const engineMarketId = drawEngineId();
    const marketAddress = deriveMarketPda(PROGRAM, engineMarketId).toBase58();
    try {
      const row = await db().predictMarket.create({
        data: {
          slug: spec.slug,
          category: spec.category,
          template: spec.template,
          round: spec.round,
          question: words.question,
          yesLabel: words.yesLabel,
          noLabel: words.noLabel,
          subjects: subjects as unknown as Prisma.InputJsonValue,
          rules: words.rules as unknown as Prisma.InputJsonValue,
          beneficiaries: subjects.flatMap((subject) => (subject.kind === "trader" ? [subject.key] : [])),
          instrument: spec.instrument,
          ...times,
          status: "draft",
          engineMarketId,
          marketAddress,
          authority: authority.publicKey.toBase58(),
          seedMicro: BigInt(spec.seedDollars) * DOLLAR,
          initialPriceBps: startChanceOf(spec),
          createdBy: actor,
        },
      });
      log("info", "predict.operator", { event: "drafted", market: row.id, slug: row.slug });
      return { id: row.id, slug: row.slug, engineMarketId: engineMarketId.toString(), marketAddress, opensAt: times.opensAt.toISOString(), closesAt: times.closesAt.toISOString(), observesAt: times.observesAt.toISOString(), question: words.question };
    } catch (error) {
      if (isUniqueConflict(error, "slug")) throw new PredictOperatorError(409, "slug_taken", "A market with this slug exists.");
      if (isUniqueConflict(error, "engineMarketId") || isUniqueConflict(error, "marketAddress")) continue;
      throw error;
    }
  }
  throw new PredictOperatorError(503, "id_exhausted", "Three drawn market ids were taken. Try again.");
}

// ---------------------------------------------------------------------------------------------------------------
// Preview and confirm
// ---------------------------------------------------------------------------------------------------------------

export const PREDICT_OPERATOR_TOOLS = ["open", "void", "settle", "reclaim"] as const;
export type PredictOperatorTool = (typeof PREDICT_OPERATOR_TOOLS)[number];
export type PredictOperatorRequest = { tool: PredictOperatorTool; target: string; digest?: string; ticket?: string };

type MarketRow = NonNullable<Awaited<ReturnType<ReturnType<typeof db>["predictMarket"]["findUnique"]>>>;

/** A change is either a database write, or a create that is signed, stored and then sent. */
type Change =
  | { says: string; kind: "write"; after: Record<string, unknown>; apply: (tx: Prisma.TransactionClient) => Promise<boolean> }
  | { says: string; kind: "create"; after: Record<string, unknown> }
  | { says: string; kind: "resolve"; after: Record<string, unknown>; decision: Decision }
  | { says: string; kind: "reclaim"; after: Record<string, unknown>; step: ReclaimStep; shares: bigint; pairs: bigint };

interface Plan {
  snapshot: Record<string, unknown>;
  says: string;
  evidence: { label: string; value: string }[];
  change: Change | null;
}

export type PredictOperatorAnswer =
  | { tool: PredictOperatorTool; target: string; dry: true; says: string; evidence: Plan["evidence"]; change: { says: string; digest: string } | null }
  | { tool: PredictOperatorTool; target: string; dry: false; done: true; says: string; auditId: string; signature: string | null };

/** Exact integers and timestamps, keys sorted: what the digest and the audit both keep. */
export function operatorJson(value: unknown): Prisma.InputJsonValue {
  return JSON.parse(
    JSON.stringify(value, (_key, item: unknown) => {
      if (typeof item === "bigint") return item.toString();
      if (item !== null && typeof item === "object" && !Array.isArray(item) && !(item instanceof Date)) return Object.fromEntries(Object.entries(item as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)));
      return item;
    }),
  ) as Prisma.InputJsonValue;
}
const hash = (value: unknown): string => createHash("sha256").update(JSON.stringify(operatorJson(value))).digest("hex").slice(0, 32);

const snapshotOf = (row: MarketRow) => ({
  // Every write moves it: a market that comes back to an earlier state (a create cleared, then opened again) is a new
  // state with a new digest, never a replay the audit's (tool, target, digest) key refuses forever.
  updatedAt: row.updatedAt.toISOString(),
  status: row.status,
  closesAt: row.closesAt.toISOString(),
  seedMicro: row.seedMicro,
  authority: row.authority,
  engineMarketId: row.engineMarketId,
  createSignature: row.createSignature,
  yesMint: row.yesMint,
  noMint: row.noMint,
});

async function marketOf(id: string): Promise<MarketRow> {
  const row = await db().predictMarket.findUnique({ where: { id } });
  if (row === null) throw new PredictOperatorError(404, "not_found", "No such market.");
  return row;
}

async function balances(connection: Connection, owner: PublicKey): Promise<{ lamports: bigint; collateral: bigint }> {
  const account = ata(COLLATERAL, owner);
  const [lamports, info] = await Promise.all([connection.getBalance(owner, "confirmed"), connection.getAccountInfo(account, "confirmed")]);
  return { lamports: BigInt(lamports), collateral: info === null ? 0n : unpackAccount(account, info).amount };
}

async function planOpen(id: string, now: Date): Promise<Plan> {
  const row = await marketOf(id);
  const snapshot = snapshotOf(row);
  const refuse = (says: string, evidence: Plan["evidence"] = []): Plan => ({ snapshot, says, evidence, change: null });
  if (row.status !== "draft") return refuse(`This market is ${row.status}; only a draft opens.`);
  const authority = predictKey("authority");
  if (authority === null || authority.publicKey.toBase58() !== row.authority) return refuse("The authority key on this server is not this market's authority.");

  if (row.createSignature !== null) {
    // A create is stored: only a finalized read decides what it became.
    const verdict = await withDevnet("operator", (connection) => readSignature(connection, row.createSignature!, row.createLastValidBlockHeight === null ? null : Number(row.createLastValidBlockHeight)));
    if (!verdict.ok) return refuse("No Devnet node answered. Check again.");
    const evidence = [{ label: "create", value: `${row.createSignature} (${verdict.value.state})` }];
    if (verdict.value.state === "pending") return refuse("The create is sent and not final yet. Check again in a minute.", evidence);
    if (verdict.value.state === "landed") {
      const chain = await withDevnet("operator", (connection) => readMarket(connection, deriveMarketPda(PROGRAM, row.engineMarketId)));
      if (!chain.ok || chain.value === null) return refuse("The create landed but the market account could not be read. Check again.", evidence);
      const market = chain.value;
      if (market.authority.toBase58() !== row.authority || market.address.toBase58() !== row.marketAddress || market.endTs !== Math.floor(row.closesAt.getTime() / 1000)) {
        return refuse("The account on chain is not this market's (authority, address or close differ). Nothing was recorded.", evidence);
      }
      const after = { ...snapshot, status: "open", yesMint: market.yesMint.toBase58(), noMint: market.noMint.toBase58() };
      return {
        snapshot,
        says: "The create landed.",
        evidence: [...evidence, { label: "yes mint", value: after.yesMint }, { label: "no mint", value: after.noMint }],
        change: {
          kind: "write",
          says: "List the market as open, with its mints from the chain.",
          after,
          apply: async (tx) => (await tx.predictMarket.updateMany({ where: { id: row.id, status: "draft", createSignature: row.createSignature }, data: { status: "open", yesMint: after.yesMint, noMint: after.noMint } })).count === 1,
        },
      };
    }
    const after = { ...snapshot, createSignature: null };
    return {
      snapshot,
      says: verdict.value.state === "expired" ? "The create never landed." : "The create failed on chain.",
      evidence,
      change: {
        kind: "write",
        says: "Clear the stored create so a fresh one can be built.",
        after,
        apply: async (tx) => (await tx.predictMarket.updateMany({ where: { id: row.id, status: "draft", createSignature: row.createSignature }, data: { createSignature: null, createTransactionBase64: null, createLastValidBlockHeight: null } })).count === 1,
      },
    };
  }

  if (row.closesAt.getTime() - now.getTime() < MIN_LEAD_MS) return refuse("Too late to open: the engine needs six minutes or more before picks close.");
  const address = deriveMarketPda(PROGRAM, row.engineMarketId);
  const read = await withDevnet("operator", async (connection) => ({ held: await balances(connection, authority.publicKey), existing: await connection.getAccountInfo(address, "confirmed") }));
  if (!read.ok) return refuse("No Devnet node answered. Check again.");
  const { held, existing } = read.value;
  const evidence = [
    { label: "market", value: `#${row.engineMarketId} at ${row.marketAddress}` },
    { label: "authority SOL", value: (Number(held.lamports) / LAMPORTS_PER_SOL).toFixed(4) },
    { label: "authority test dollars", value: (held.collateral / DOLLAR).toString() },
    { label: "picks close", value: utcText(row.closesAt) },
  ];
  if (existing !== null) return refuse("An account already exists at this market's address. Nothing will be sent.", evidence);
  if (held.lamports < MIN_AUTHORITY_LAMPORTS) return refuse("The authority holds too little SOL to create a market.", evidence);
  if (held.collateral < row.seedMicro) return refuse(`The authority holds fewer test dollars than the ${row.seedMicro / DOLLAR}-dollar seed.`, evidence);
  return {
    snapshot,
    says: "Ready to open.",
    evidence,
    change: { kind: "create", says: `Create market #${row.engineMarketId} on Devnet and seed it with ${row.seedMicro / DOLLAR} test dollars.`, after: { ...snapshot, sending: true } },
  };
}

type Tx = Prisma.TransactionClient;

const readingsOf = (client: Pick<Tx, "predictEvidence">, marketId: string) =>
  client.predictEvidence.findMany({ where: { marketId, observation: { in: completeObservationsOf("end") } }, select: { subject: true, observation: true, sha256: true } });

/**
 * Every confirmed change takes the market's row first, so two confirmations on one market run one after the other: a
 * void and a settle can never both commit (their checks would otherwise read past each other).
 */
async function lockMarket(tx: Tx, id: string): Promise<void> {
  await tx.$queryRaw`SELECT "id" FROM "PredictMarket" WHERE "id" = ${id} FOR UPDATE`;
}

async function planVoid(id: string, now: Date): Promise<Plan> {
  const row = await marketOf(id);
  const snapshot = snapshotOf(row);
  const refuse = (says: string): Plan => ({ snapshot, says, evidence: [], change: null });
  const decided = await db().predictDecision.findUnique({ where: { marketId: row.id }, select: { resolveSignature: true } });
  if (decided?.resolveSignature) return refuse("A resolve was sent for this market; it cannot be voided.");
  const unsent = row.status === "draft" && row.createSignature === null;
  const closed = ["open", "closed", "observing", "awaiting_verification"].includes(row.status) && now.getTime() >= row.closesAt.getTime();
  if (!unsent && !closed) return refuse(row.status === "draft" ? "A create is stored for this draft: settle it with open first." : row.status === "open" ? "Picks are still open; a market is never voided while people can pick." : `This market is ${row.status}.`);
  // A listed market is void only by its frozen rule: a reading still MISSING past its deadline (result.ts
  // readingDeadlineOf): the start reading's when it never came, else the end reading's. Once both readings are stored
  // the result exists and the market settles on it; it is never voided, decided or not (a void after both readings
  // would let the holder of the admin token cancel a result it had already seen).
  const keys = subjectKeysOf(row.subjects);
  const readings = await readingsOf(db(), row.id);
  const started = readingComplete(keys, readings, "start");
  if (!unsent && started && readingComplete(keys, readings, "end")) return refuse("Both readings are stored: this market settles on them and is never voided.");
  const voidAfter = readingDeadlineOf(row, started ? "end" : "start");
  if (!unsent) {
    if (now.getTime() <= voidAfter.getTime()) return refuse(`The result's reading is not late yet: a market is void only if it is still missing after ${utcText(voidAfter)}.`);
    if (decided !== null) return refuse("This market's reading came and its result is decided; it cannot be voided.");
  }
  const after = { ...snapshot, status: "void" };
  return {
    snapshot,
    says: unsent ? "A draft that was never sent." : "Picks are closed, the result's reading is missing past its deadline, and no result was sent.",
    evidence: [{ label: "status", value: row.status }, ...(unsent ? [] : [{ label: "void after", value: utcText(voidAfter) }])],
    change: {
      kind: "write",
      says: "Void the market: it stays unresolved and nothing is paid out.",
      after,
      apply: async (tx) => {
        // Under the market's row lock (taken by the confirm): a decision, or a reading, written between the check and
        // the confirm wins over the void.
        if (!unsent && (await tx.predictDecision.count({ where: { marketId: row.id } })) > 0) return false;
        if (!unsent && readingComplete(keys, await readingsOf(tx, row.id), started ? "end" : "start")) return false;
        return (await tx.predictMarket.updateMany({ where: { id: row.id, status: row.status, createSignature: row.createSignature }, data: { status: "void" } })).count === 1;
      },
    },
  };
}

const sideOfChain = (winningSide: number): "yes" | "no" | null => (winningSide === 1 ? "yes" : winningSide === 2 ? "no" : null);

type StoredReading = { subject: string; observation: string; value: string; sourceAt: Date; sha256: string };
/** The start and end readings of a market as one comparable text: subject, observation, value, time and sha256. */
const readingsText = (rows: readonly StoredReading[]): string =>
  rows
    .filter((row) => row.observation === "start" || row.observation === "end")
    .map((row) => `${row.subject} ${row.observation} ${row.value} ${row.sourceAt.toISOString()} ${row.sha256}`)
    .sort()
    .join("\n");

/**
 * A field option settles only beside its group: every other option listed with it has the same field and times and, once it holds readings, the very same
 * start and end readings as this one, row for row; and when this one decides YES, no other option decided or decides YES.
 * With one shared reading two options can never both win; this refuses before anything is signed if they somehow could.
 */
async function groupSettleCheck(row: MarketRow, keys: readonly string[], stored: readonly StoredReading[], decision: Decision): Promise<string | null> {
  const key = groupOf(row.rules)!.key;
  const others = (
    await db().predictMarket.findMany({ where: { template: row.template, id: { not: row.id }, status: { not: "draft" } }, select: { id: true, slug: true, rules: true, subjects: true, measureFrom: true, observesAt: true } })
  ).filter((other) => groupOf(other.rules)?.key === key);
  if (others.length === 0) return null;
  const ids = others.map((other) => other.id);
  const [evidence, decisions] = await Promise.all([
    db().predictEvidence.findMany({ where: { marketId: { in: ids }, observation: { in: [...DECISION_OBSERVATIONS] } } }),
    db().predictDecision.findMany({ where: { marketId: { in: ids } }, select: { marketId: true, side: true } }),
  ]);
  const mine = readingsText(stored);
  for (const other of others) {
    if (subjectKeysOf(other.subjects).join(",") !== keys.join(",") || other.measureFrom.getTime() !== row.measureFrom.getTime() || other.observesAt.getTime() !== row.observesAt.getTime()) {
      return `Option ${other.slug} of this group has another field of traders or other times. Nothing was settled; investigate.`;
    }
    const theirs = evidence.filter((one) => one.marketId === other.id);
    if (theirs.length > 0 && readingsText(theirs) !== mine) return `Option ${other.slug} of this group holds other readings than this one. Nothing was settled; investigate.`;
    if (decision.side !== "yes") continue;
    if (decisions.some((one) => one.marketId === other.id && one.side === "yes")) return `Option ${other.slug} of this group was settled YES; two options of one field never both win. Nothing was settled; investigate.`;
    if (theirs.length > 0 && decisionOf(other.rules, subjectKeysOf(other.subjects), theirs)?.side === "yes") return `Option ${other.slug} of this group also decides YES. Nothing was settled; investigate.`;
  }
  return null;
}

async function planSettle(id: string, now: Date): Promise<Plan> {
  const row = await marketOf(id);
  const decided = await db().predictDecision.findUnique({ where: { marketId: row.id } });
  // The decision's state is part of what a confirmation binds to.
  const snapshot = { ...snapshotOf(row), decided: decided?.side ?? null, resolveSignature: decided?.resolveSignature ?? null, resolvedAt: decided?.resolvedAt?.toISOString() ?? null };
  const refuse = (says: string, evidence: Plan["evidence"] = []): Plan => ({ snapshot, says, evidence, change: null });
  if (row.status === "resolved") return refuse("This market is resolved.");
  if (row.status !== "awaiting_verification") return refuse(`This market is ${row.status}; it settles once both readings are stored (awaiting verification).`);
  if (now.getTime() < row.resolvesAfter.getTime()) return refuse(`Not before ${utcText(row.resolvesAfter)}.`);
  const authority = predictKey("authority");
  if (authority === null || authority.publicKey.toBase58() !== row.authority) return refuse("The authority key on this server is not this market's authority.");

  // From stored evidence only, never a fresh read: a retry cannot flip the side.
  const keys = subjectKeysOf(row.subjects);
  const stored = await db().predictEvidence.findMany({ where: { marketId: row.id, observation: { in: [...DECISION_OBSERVATIONS] } }, orderBy: [{ subject: "asc" }, { observation: "asc" }] });
  const decision = decisionOf(row.rules, keys, stored);
  if (decision === null) return refuse("The stored readings are not complete for every trader. Nothing to settle.");
  const evidence: Plan["evidence"] = [
    ...decision.values.map((value) => ({ label: value.subject, value: `${value.start} -> ${value.end} (change ${value.change}${value.return === undefined ? "" : `, return ${value.return}`})` })),
    ...stored.map((one) => ({ label: `${one.observation} ${one.subject.slice(0, 12)}`, value: `${one.value} at ${one.sourceAt.toISOString()} sha256 ${one.sha256.slice(0, 16)}` })),
    { label: "side", value: decision.side },
  ];
  if (groupOf(row.rules) !== null) {
    const wrong = await groupSettleCheck(row, keys, stored, decision);
    if (wrong !== null) return refuse(wrong, evidence);
  }
  if (decided !== null && decided.side !== decision.side) {
    log("error", "predict.operator", { event: "decision_mismatch", market: row.id, stored: decided.side, computed: decision.side });
    return refuse(`The stored decision (${decided.side}) is not what the stored readings give (${decision.side}). Nothing was changed; investigate.`, evidence);
  }

  if (decided?.resolveSignature) {
    // A resolve is stored: only a finalized read decides what it became.
    const verdict = await withDevnet("operator", (connection) => readSignature(connection, decided.resolveSignature!, decided.resolveLastValidBlockHeight === null ? null : Number(decided.resolveLastValidBlockHeight)));
    if (!verdict.ok) return refuse("No Devnet node answered. Check again.", evidence);
    evidence.push({ label: "resolve", value: `${decided.resolveSignature} (${verdict.value.state})` });
    if (verdict.value.state === "pending") return refuse("The resolve is sent and not final yet. Check again in a minute (the worker sends the same bytes again).", evidence);
    if (verdict.value.state === "landed") {
      const after = { ...snapshot, status: "resolved" };
      return {
        snapshot, says: "The resolve landed.", evidence,
        change: {
          kind: "write", says: "Record the market as resolved.", after,
          apply: async (tx) => {
            const market = await tx.predictMarket.updateMany({ where: { id: row.id, status: "awaiting_verification" }, data: { status: "resolved" } });
            const marked = await tx.predictDecision.updateMany({ where: { marketId: row.id, resolveSignature: decided.resolveSignature, resolvedAt: null }, data: { resolvedAt: now } });
            return market.count === 1 && marked.count === 1;
          },
        },
      };
    }
    return {
      snapshot, says: verdict.value.state === "expired" ? "The resolve never landed." : "The resolve failed on chain.", evidence,
      change: {
        kind: "write", says: "Clear the stored resolve so a fresh one can be signed.", after: { ...snapshot, resolveSignature: null },
        apply: async (tx) => (await tx.predictDecision.updateMany({ where: { marketId: row.id, resolveSignature: decided.resolveSignature, resolvedAt: null }, data: { resolveSignature: null, resolveTransactionBase64: null, resolveLastValidBlockHeight: null } })).count === 1,
      },
    };
  }

  // Nothing stored: what does the chain say? A market resolved already (by anyone holding its authority) is recorded
  // when it matches the stored readings, and never resolved a second time.
  const chain = await withDevnet("operator", (connection) => readMarket(connection, deriveMarketPda(PROGRAM, row.engineMarketId)));
  if (!chain.ok || chain.value === null) return refuse("The market account could not be read. Check again.", evidence);
  if (chain.value.address.toBase58() !== row.marketAddress || chain.value.authority.toBase58() !== row.authority) return refuse("The account on chain is not this market's. Nothing was recorded.", evidence);
  if (chain.value.resolved) {
    const onChain = sideOfChain(chain.value.winningSide);
    if (onChain !== decision.side) {
      log("error", "predict.operator", { event: "resolved_elsewhere", market: row.id, chain: onChain, readings: decision.side });
      return refuse(`The chain shows this market resolved to ${onChain ?? "an unknown side"}, the stored readings give ${decision.side}. Nothing was recorded; investigate.`, evidence);
    }
    const after = { ...snapshot, status: "resolved", decided: decision.side };
    return {
      snapshot, says: "The chain already shows this market resolved, to the side the stored readings give.", evidence,
      change: {
        kind: "write", says: `Record the decision (${decision.side}) and the market as resolved.`, after,
        apply: async (tx) => {
          if (decided === null) await tx.predictDecision.create({ data: { marketId: row.id, side: decision.side, evidenceVersion: 1, values: operatorJson(decision.values), decidedBy: "chain", resolvedAt: now } });
          else if ((await tx.predictDecision.updateMany({ where: { marketId: row.id, resolveSignature: null, resolvedAt: null }, data: { resolvedAt: now } })).count !== 1) return false;
          return (await tx.predictMarket.updateMany({ where: { id: row.id, status: "awaiting_verification" }, data: { status: "resolved" } })).count === 1;
        },
      },
    };
  }
  return {
    snapshot, says: `Both readings are stored: ${decision.side.toUpperCase()} wins.`, evidence,
    change: { kind: "resolve", says: `Write the decision (${decision.side}) from the stored readings, sign the resolve with the authority, store it, then send it.`, after: { ...snapshot, decided: decision.side, values: decision.values }, decision },
  };
}

/** A listed market: its create landed. Only these hold a seed on chain. */
const LISTED = ["open", "closed", "observing", "awaiting_verification", "resolved", "void"];
/** What the authority needs to pay a step itself: the fee and the rent of up to three token accounts it may create. */
const MIN_RECLAIM_LAMPORTS = BigInt(Math.round(0.01 * LAMPORTS_PER_SOL));
/** Micro test dollars as text, exact ("41.290119"). */
const dollarsText = (micro: bigint): string => {
  const whole = micro / DOLLAR;
  const part = micro % DOLLAR;
  return part === 0n ? whole.toString() : `${whole}.${part.toString().padStart(6, "0").replace(/0+$/, "")}`;
};

/** The last take-back step sent for a market, from its audit (the signature is audited before the bytes leave). */
async function lastReclaimOf(id: string): Promise<{ signature: string; lastValidBlockHeight: number | null } | null> {
  const last = await db().predictOperatorAction.findFirst({ where: { tool: "reclaim", target: id }, orderBy: { createdAt: "desc" }, select: { chainEvidence: true } });
  const evidence = (last?.chainEvidence ?? null) as { signature?: unknown; lastValidBlockHeight?: unknown } | null;
  if (typeof evidence?.signature !== "string") return null;
  return { signature: evidence.signature, lastValidBlockHeight: typeof evidence.lastValidBlockHeight === "number" ? evidence.lastValidBlockHeight : null };
}

async function planReclaim(id: string, now: Date): Promise<Plan> {
  const row = await marketOf(id);
  const base: Record<string, unknown> = snapshotOf(row);
  const refuse = (says: string, evidence: Plan["evidence"] = [], snapshot = base): Plan => ({ snapshot, says, evidence, change: null });
  if (!LISTED.includes(row.status)) return refuse(`This market is ${row.status}; only a listed market holds a seed.`);
  // Before the close the seed IS the liquidity people pick against: it stays until picks close.
  if (now.getTime() < row.closesAt.getTime()) return refuse(`Picks are open until ${utcText(row.closesAt)}; the seed stays in the market until then.`);
  const authority = predictKey("authority");
  if (authority === null || authority.publicKey.toBase58() !== row.authority) return refuse("The authority key on this server is not this market's authority.");

  const last = await lastReclaimOf(row.id);
  const read = await withDevnet("operator", async (connection) => {
    const market = await readMarket(connection, deriveMarketPda(PROGRAM, row.engineMarketId));
    if (market === null) return null;
    const [holding, held, lastState] = await Promise.all([
      readSeedHolding(connection, market, authority.publicKey),
      connection.getBalance(authority.publicKey, "confirmed"),
      last === null ? Promise.resolve(null) : readSignature(connection, last.signature, last.lastValidBlockHeight).then((verdict) => verdict.state),
    ]);
    // After the result the shares can no longer be withdrawn: what the position still owes comes out through the
    // residuals claim, and only the engine's own simulation tells how much is pending (engine.ts pendingResiduals).
    const pending = market.resolved && holding.shares > 0n ? await pendingResiduals(connection, market, authority.publicKey) : null;
    return { market, holding, lamports: BigInt(held), lastState, pending };
  });
  if (!read.ok) return refuse("No Devnet node answered. Check again.");
  if (read.value === null) return refuse("The market account could not be read. Check again.");
  const { market, holding, lamports, lastState, pending } = read.value;
  if (market.address.toBase58() !== row.marketAddress || market.authority.toBase58() !== row.authority) return refuse("The account on chain is not this market's. Nothing will be sent.");

  // What the chain holds is part of what a confirmation binds to: a step that landed in between moves the digest.
  const pendingTotal = pending === null ? 0n : pending.yes + pending.no;
  const snapshot = { ...base, shares: holding.shares, residuals: holding.residuals, pending: pendingTotal, yes: holding.yes, no: holding.no, resolved: market.resolved, winningSide: market.winningSide, last: last?.signature ?? null, lastState };
  const winning = sideOfChain(market.winningSide);
  const evidence: Plan["evidence"] = [
    { label: "LP shares", value: holding.shares.toString() },
    { label: "LP excess YES+NO", value: dollarsText(holding.residuals) },
    ...(market.resolved && holding.shares > 0n ? [{ label: "LP pending YES+NO (simulated)", value: pending === null ? "could not be read" : dollarsText(pendingTotal) }] : []),
    { label: "YES held", value: dollarsText(holding.yes) },
    { label: "NO held", value: dollarsText(holding.no) },
    { label: "result on chain", value: market.resolved ? (winning ?? "unknown side") : "not resolved" },
    ...(last === null ? [] : [{ label: "last step", value: `${last.signature} (${lastState})` }]),
  ];
  if (lastState === "pending") return refuse("The last step is sent and not final yet. Check again in a minute.", evidence, snapshot);
  if (lamports < MIN_RECLAIM_LAMPORTS) return refuse("The authority holds too little SOL to pay for the step.", evidence, snapshot);

  const pairs = holding.yes < holding.no ? holding.yes : holding.no;
  let step: ReclaimStep;
  let says: string;
  if (holding.shares > 0n && !market.resolved) {
    step = "withdraw";
    says = "Withdraw the seed's liquidity: the pool hands back YES and NO tokens with any residuals. Run reclaim again to redeem the matched pairs.";
  } else if (holding.shares > 0n && pending === null) {
    // Resolved with shares left: the engine refuses a withdraw, and nothing is signed until it says what it owes.
    return refuse("The market is resolved and its liquidity can only come back through the residuals claim, whose amount could not be read. Check again.", evidence, snapshot);
  } else if (holding.residuals > 0n || pendingTotal > 0n) {
    // Excess on a position without shares, or what a resolved market's shares still owe: the record never comes while
    // any of it is left.
    step = "residuals";
    const amount = holding.residuals > pendingTotal ? holding.residuals : pendingTotal;
    says = `Claim the LP position's ${dollarsText(amount)} YES and NO tokens. Run reclaim again to redeem the matched pairs.`;
  } else if (pairs > 0n) {
    step = "redeem";
    says = `Redeem ${dollarsText(pairs)} matched YES+NO pairs for ${dollarsText(pairs)} test dollars.`;
  } else if (market.resolved && (holding.yes > 0n || holding.no > 0n)) {
    step = "claim";
    const paid = winning === "yes" ? holding.yes : winning === "no" ? holding.no : 0n;
    says = paid > 0n ? `Claim ${dollarsText(paid)} test dollars on the winning side; the engine closes both token accounts.` : "Burn the losing side's tokens; the engine closes both token accounts and their rent comes back.";
  } else if (holding.yes > 0n || holding.no > 0n) {
    return refuse(`What is left is one side only (${dollarsText(holding.yes > 0n ? holding.yes : holding.no)} ${holding.yes > 0n ? "YES" : "NO"}); it pays only if that side wins. Run reclaim again once the market is resolved.`, evidence, snapshot);
  } else if (row.seedReclaimedAt === null) {
    return {
      snapshot, says: "Nothing of the seed is left on chain.", evidence,
      change: {
        kind: "write", says: "Record the seed as taken back.", after: { ...snapshot, seedReclaimed: true },
        apply: async (tx) => (await tx.predictMarket.updateMany({ where: { id: row.id, seedReclaimedAt: null }, data: { seedReclaimedAt: now } })).count === 1,
      },
    };
  } else {
    return refuse("Nothing of the seed is left to take back.", evidence, snapshot);
  }
  return { snapshot, says: "Picks are closed and the seed can come back.", evidence, change: { kind: "reclaim", says, after: { ...snapshot, step }, step, shares: holding.shares, pairs } };
}

const PLANS: Record<PredictOperatorTool, (id: string, now: Date) => Promise<Plan>> = { open: planOpen, void: planVoid, settle: planSettle, reclaim: planReclaim };

/** Sign one take-back step with the authority and audit its signature BEFORE any byte leaves. */
async function signAndStoreReclaim(row: MarketRow, change: Extract<Change, { kind: "reclaim" }>, input: { digest: string; ticket: string; actor: string; tool: PredictOperatorTool; before: unknown }): Promise<{ auditId: string; signature: string; bytes: Uint8Array }> {
  const authority = predictKey("authority");
  if (authority === null || authority.publicKey.toBase58() !== row.authority) throw new PredictOperatorError(409, "state_changed", "The authority key changed. Run the check again.");
  const built = await withDevnet("operator", async (connection) => {
    const market = await readMarket(connection, deriveMarketPda(PROGRAM, row.engineMarketId));
    if (market === null) throw new Error("market account missing");
    const instructions = await reclaimInstructions(connection, { authority: authority.publicKey, market, step: change.step, shares: change.shares, pairs: change.pairs });
    return compile(connection, authority.publicKey, instructions);
  });
  if (!built.ok) throw new PredictOperatorError(503, "no_node", "No Devnet node answered. Nothing was signed.");
  const { transaction, lastValidBlockHeight } = built.value;
  transaction.sign([authority]);
  const signature = bs58.encode(transaction.signatures[0]!);
  const bytes = transaction.serialize();
  const auditId = await db().$transaction(async (tx) => {
    await lockMarket(tx, row.id);
    // The market still in the state the confirmation saw (snapshotOf's updatedAt moves with every write).
    const seen = new Date(String((input.before as { updatedAt?: unknown }).updatedAt));
    if ((await tx.predictMarket.count({ where: { id: row.id, updatedAt: seen } })) !== 1) throw new PredictOperatorError(409, "state_changed", "This market changed. Run the check again.");
    await tx.predictMarket.update({ where: { id: row.id }, data: { seedReclaimSignature: signature } });
    const audit = await tx.predictOperatorAction.create({
      data: { tool: input.tool, target: row.id, actorFingerprint: input.actor, digest: input.digest, ticket: input.ticket, before: operatorJson(input.before), after: operatorJson(change.after), chainEvidence: operatorJson({ signature, lastValidBlockHeight, step: change.step, shares: change.shares, pairs: change.pairs }) },
    });
    return audit.id;
  });
  return { auditId, signature, bytes };
}

/** Write the decision, sign the resolve once and store it with the decision BEFORE any byte leaves. */
async function signAndStoreResolve(row: MarketRow, decision: Decision, input: { digest: string; ticket: string; actor: string; tool: PredictOperatorTool; before: unknown; after: unknown }): Promise<{ auditId: string; signature: string; bytes: Uint8Array }> {
  const authority = predictKey("authority");
  if (authority === null || authority.publicKey.toBase58() !== row.authority) throw new PredictOperatorError(409, "state_changed", "The authority key changed. Run the check again.");
  const built = await withDevnet("operator", async (connection) => {
    const instructions = await resolveInstructions(connection, { authority: authority.publicKey, market: deriveMarketPda(PROGRAM, row.engineMarketId), side: decision.side });
    return compile(connection, authority.publicKey, instructions);
  });
  if (!built.ok) throw new PredictOperatorError(503, "no_node", "No Devnet node answered. Nothing was signed.");
  const { transaction, lastValidBlockHeight } = built.value;
  transaction.sign([authority]);
  const signature = bs58.encode(transaction.signatures[0]!);
  const bytes = transaction.serialize();
  const stored = { resolveSignature: signature, resolveTransactionBase64: Buffer.from(bytes).toString("base64"), resolveLastValidBlockHeight: BigInt(lastValidBlockHeight) };
  const auditId = await db().$transaction(async (tx) => {
    await lockMarket(tx, row.id);
    if ((await tx.predictMarket.count({ where: { id: row.id, status: "awaiting_verification" } })) !== 1) throw new PredictOperatorError(409, "state_changed", "This market changed. Run the check again.");
    const existing = await tx.predictDecision.findUnique({ where: { marketId: row.id } });
    if (existing === null) {
      await tx.predictDecision.create({ data: { marketId: row.id, side: decision.side, evidenceVersion: 1, values: operatorJson(decision.values), decidedBy: input.actor, ...stored } });
    } else {
      const moved = await tx.predictDecision.updateMany({ where: { marketId: row.id, side: decision.side, resolveSignature: null, resolvedAt: null }, data: stored });
      if (moved.count !== 1) throw new PredictOperatorError(409, "state_changed", "This market's decision changed. Run the check again.");
    }
    const audit = await tx.predictOperatorAction.create({
      data: { tool: input.tool, target: row.id, actorFingerprint: input.actor, digest: input.digest, ticket: input.ticket, before: operatorJson(input.before), after: operatorJson(input.after), chainEvidence: operatorJson({ signature, lastValidBlockHeight, side: decision.side }) },
    });
    return audit.id;
  });
  return { auditId, signature, bytes };
}

/** Sign the create once and store it BEFORE any byte leaves; the same bytes then walk the operator's nodes. */
async function signAndStoreCreate(row: MarketRow, input: { digest: string; ticket: string; actor: string; tool: PredictOperatorTool; before: unknown; after: unknown }): Promise<{ auditId: string; signature: string; bytes: Uint8Array }> {
  const authority = predictKey("authority");
  if (authority === null || authority.publicKey.toBase58() !== row.authority) throw new PredictOperatorError(409, "state_changed", "The authority key changed. Run the check again.");
  const built = await withDevnet("operator", async (connection) => {
    const instructions = await createMarketInstructions(connection, {
      authority: authority.publicKey,
      marketId: row.engineMarketId,
      endTs: Math.floor(row.closesAt.getTime() / 1000),
      name: row.slug,
      initialPriceBps: row.initialPriceBps,
      seedMicro: row.seedMicro,
    });
    return compile(connection, authority.publicKey, instructions);
  });
  if (!built.ok) throw new PredictOperatorError(503, "no_node", "No Devnet node answered. Nothing was signed.");
  const { transaction, lastValidBlockHeight } = built.value;
  transaction.sign([authority]);
  const signature = bs58.encode(transaction.signatures[0]!);
  const bytes = transaction.serialize();
  const auditId = await db().$transaction(async (tx) => {
    const stored = await tx.predictMarket.updateMany({
      where: { id: row.id, status: "draft", createSignature: null },
      data: { createSignature: signature, createTransactionBase64: Buffer.from(bytes).toString("base64"), createLastValidBlockHeight: BigInt(lastValidBlockHeight) },
    });
    if (stored.count !== 1) throw new PredictOperatorError(409, "state_changed", "This market changed. Run the check again.");
    const audit = await tx.predictOperatorAction.create({
      data: { tool: input.tool, target: row.id, actorFingerprint: input.actor, digest: input.digest, ticket: input.ticket, before: operatorJson(input.before), after: operatorJson(input.after), chainEvidence: operatorJson({ signature, lastValidBlockHeight }) },
    });
    return audit.id;
  });
  return { auditId, signature, bytes };
}

/** Stored signed bytes (a create or a resolve) to every operator node in turn until one answers. Harmless to repeat: the
 *  chain takes them once. */
export async function sendStoredCreate(bytes: Uint8Array): Promise<BroadcastAnswer> {
  const sent = await withDevnet("operator", async (connection) => {
    const answer = await broadcast(connection, bytes);
    if (!answer.ok && answer.reason === "unanswered") throw new Error("unanswered");
    return answer;
  });
  return sent.ok ? sent.value : { ok: false, reason: "unanswered" };
}

export async function executePredictOperator(input: PredictOperatorRequest, actor: string, now: Date = new Date()): Promise<PredictOperatorAnswer> {
  if ((input.digest === undefined) !== (input.ticket === undefined)) throw new PredictOperatorError(400, "invalid_request", "Confirm with both the check's digest and a case reference.");
  const plan = await PLANS[input.tool](input.target, now);
  const stateDigest = hash({ tool: input.tool, target: input.target, snapshot: plan.snapshot });
  const digest = plan.change === null ? null : stateDigest + hash({ after: plan.change.after });
  if (input.digest === undefined) {
    return { tool: input.tool, target: input.target, dry: true, says: plan.says, evidence: plan.evidence.slice(0, 12), change: plan.change === null ? null : { says: plan.change.says, digest: digest! } };
  }
  if (input.digest.slice(0, 32) !== stateDigest) throw new PredictOperatorError(409, "state_changed", "This market changed. Run the check again.");
  if (plan.change === null) throw new PredictOperatorError(409, "not_allowed", plan.says);
  if (input.digest !== digest) throw new PredictOperatorError(409, "state_changed", "This market changed. Run the check again.");
  const change = plan.change;
  try {
    if (change.kind === "create") {
      // Spending the authority's SOL and seed dollars is the switch's word `create` (and with it `worker`), besides the
      // admin token: the owner's off switch for opening markets holds against the token too.
      if (!(await predictPartOn("create"))) throw new PredictOperatorError(409, "not_allowed", "Opening markets is switched off (Config predict.on has no create, or no worker). Nothing was signed.");
      const row = await marketOf(input.target);
      const stored = await signAndStoreCreate(row, { digest: digest!, ticket: input.ticket!, actor, tool: input.tool, before: plan.snapshot, after: change.after });
      const answer = await sendStoredCreate(stored.bytes);
      log("info", "predict.operator", { event: "create_sent", market: row.id, answer: answer.ok ? (answer.already ? "already" : "ok") : answer.reason });
      const says = answer.ok ? "Sent. Run open again once it is final to list the market." : `Stored and not yet taken by a node (${answer.reason}). Run open again: a finalized read decides, and the stored bytes are resent.`;
      return { tool: input.tool, target: input.target, dry: false, done: true, says, auditId: stored.auditId, signature: stored.signature };
    }
    if (change.kind === "resolve") {
      // Moving a market's result is the switch's word `resolve` (with `worker`), besides the admin token and the
      // operator's go.
      if (!(await predictPartOn("resolve"))) throw new PredictOperatorError(409, "not_allowed", "Settling is switched off (Config predict.on has no resolve, or no worker). Nothing was signed.");
      const row = await marketOf(input.target);
      const stored = await signAndStoreResolve(row, change.decision, { digest: digest!, ticket: input.ticket!, actor, tool: input.tool, before: plan.snapshot, after: change.after });
      const answer = await sendStoredCreate(stored.bytes);
      log("info", "predict.operator", { event: "resolve_sent", market: row.id, side: change.decision.side, answer: answer.ok ? (answer.already ? "already" : "ok") : answer.reason });
      const says = answer.ok ? "Sent. Run settle again once it is final to record the market as resolved." : `Stored and not yet taken by a node (${answer.reason}). Run settle again: a finalized read decides, and the stored bytes are resent.`;
      return { tool: input.tool, target: input.target, dry: false, done: true, says, auditId: stored.auditId, signature: stored.signature };
    }
    if (change.kind === "reclaim") {
      // The authority signs a take-back only while the owner's switch holds `resolve` (with `worker`): the off switch
      // stops every authority signature, not only opening and settling.
      if (!(await predictPartOn("resolve"))) throw new PredictOperatorError(409, "not_allowed", "Taking seeds back is switched off (Config predict.on has no resolve, or no worker). Nothing was signed.");
      const row = await marketOf(input.target);
      const stored = await signAndStoreReclaim(row, change, { digest: digest!, ticket: input.ticket!, actor, tool: input.tool, before: plan.snapshot });
      const answer = await sendStoredCreate(stored.bytes);
      log("info", "predict.operator", { event: "reclaim_sent", market: row.id, step: change.step, answer: answer.ok ? (answer.already ? "already" : "ok") : answer.reason });
      const says = answer.ok ? `Sent (${change.step}). Run reclaim again once it is final for the next step.` : `Signed and audited, not yet taken by a node (${answer.reason}). Run reclaim again: nothing new is built while it may land.`;
      return { tool: input.tool, target: input.target, dry: false, done: true, says, auditId: stored.auditId, signature: stored.signature };
    }
    const auditId = await db().$transaction(
      async (tx) => {
        await lockMarket(tx, input.target);
        if (!(await change.apply(tx))) throw new PredictOperatorError(409, "state_changed", "This market changed. Run the check again.");
        const audit = await tx.predictOperatorAction.create({
          data: { tool: input.tool, target: input.target, actorFingerprint: actor, digest: digest!, ticket: input.ticket!, before: operatorJson(plan.snapshot), after: operatorJson(change.after), chainEvidence: operatorJson(plan.evidence) },
        });
        return audit.id;
      },
      { timeout: 15_000 },
    );
    log("info", "predict.operator", { event: input.tool, market: input.target, says: change.says });
    return { tool: input.tool, target: input.target, dry: false, done: true, says: change.says, auditId, signature: null };
  } catch (error) {
    if (error instanceof PredictOperatorError) throw error;
    if (error !== null && typeof error === "object" && "code" in error && ["P2002", "P2034"].includes(String((error as { code: unknown }).code))) throw new PredictOperatorError(409, "state_changed", "This market changed. Run the check again.");
    throw error;
  }
}

/** The operator's list: every market, drafts included, with what the next step is. */
export async function operatorMarkets(): Promise<{ id: string; slug: string; status: string; closesAt: string; createSignature: string | null; question: string }[]> {
  const rows = await db().predictMarket.findMany({ orderBy: [{ closesAt: "desc" }], take: 200, select: { id: true, slug: true, status: true, closesAt: true, createSignature: true, question: true } });
  return rows.map((row) => ({ ...row, closesAt: row.closesAt.toISOString() }));
}
