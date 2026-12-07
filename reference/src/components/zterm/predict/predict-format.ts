import { MICRO_PER_DOLLAR, type MarketSubjectKey, type PredictMarketView, type PredictReading, type PredictSide, type PredictSubject } from "@/lib/predict/contract";

import type { FormBySubject } from "@/lib/predict/form-view";

import { countedSigned } from "../money";

/**
 * PREDICT'S WORDS AND FIGURES ON SCREEN: what a prediction means, its price,
 * amount, fee, impact, the most it can lose, when picks close, where the result comes from and its status. No protocol
 * name and no accounting term; never a return worked out from the headline price; no countdown that resets. A figure
 * that was not read is drawn as nothing, never as a dash or a zero.
 */

/** Test dollars from whole micro-units (the contract's strings), e.g. "25000000" -> "$25.00". Null for an unreadable value. */
export function dollars(micro: string | null | undefined): string | null {
  if (micro == null || !/^-?\d{1,20}$/.test(micro)) return null;
  const value = BigInt(micro);
  const size = value < 0n ? -value : value;
  const whole = size / MICRO_PER_DOLLAR;
  const cents = (size % MICRO_PER_DOLLAR) / 10_000n;
  return `${value < 0n ? "−" : ""}$${whole.toLocaleString("en-US")}.${cents.toString().padStart(2, "0")}`;
}

/** Whole tokens from micro-units, two decimals ("42291000" -> "42.29"). */
export function tokens(micro: string | null | undefined): string | null {
  const said = dollars(micro);
  return said === null ? null : said.replace("$", "");
}

/** A US-dollar amount Hyperliquid wrote as text ("-9500.25"), grouped, with its sign when `signed`: "+$2,499.75". */
export function usdText(value: string | null | undefined, signed = false): string | null {
  if (value == null || !/^-?\d+(\.\d+)?$/.test(value)) return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const body = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return `${n < 0 ? "−" : signed && n > 0 ? "+" : ""}$${body}`;
}

/** The chance a price stands for, whole percent: 0.57 -> "57%". */
export const chance = (p: number): string => `${Math.round(p * 100)}%`;
/** A token's price in test cents: 0.57 -> "57¢". A winning token pays $1. */
export const cents = (p: number): string => `${Math.round(p * 100)}¢`;
/** A side's own price from the market's YES price. */
export const sidePrice = (yes: number, side: PredictSide): number => (side === "yes" ? yes : 1 - yes);

/** A span of time in its two largest units: "2d 3h", "5h 20m", "4m 05s". Never negative. */
export function span(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86_400);
  const h = Math.floor((s % 86_400) / 3_600);
  const m = Math.floor((s % 3_600) / 60);
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${String(m).padStart(2, "0")}m`;
  return `${m}m ${String(s % 60).padStart(2, "0")}s`;
}

/**
 * The name of a time zone as people read it: "UTC", "GMT+8". `timeZone` undefined = the viewer's own zone. Every time a
 * Predict screen prints says which clock it is on (never two unlabelled clocks, the timeline in local time beside the
 * frozen rules in UTC).
 */
export function zoneOf(timeZone?: string, at: Date = new Date()): string {
  try {
    const name = new Intl.DateTimeFormat("en-GB", { timeZone, timeZoneName: "short" }).formatToParts(at).find((one) => one.type === "timeZoneName")?.value;
    return name === undefined || name === "GMT" ? "UTC" : name;
  } catch {
    return "UTC";
  }
}

/** A moment with its clock: "Sat 5 Dec, 21:00 GMT+8". `timeZone` undefined = the viewer's own zone. Empty for an
 *  unreadable time. */
export function when(iso: string, timeZone?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const day = at.toLocaleDateString("en-GB", { timeZone, weekday: "short", day: "numeric", month: "short" });
  const time = at.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hour12: false });
  return `${day}, ${time} ${zoneOf(timeZone, at)}`;
}

/** A moment in a table: "4 Dec, 12:36:20" (seconds: a reading's time is to the second). Its clock is named once, in
 *  the table's heading (`zoneOf`). */
export function whenShort(iso: string, timeZone?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const day = at.toLocaleDateString("en-GB", { timeZone, day: "numeric", month: "short" });
  const time = at.toLocaleTimeString("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
  return `${day}, ${time}`;
}

/** How long ago a moment was, for a reading's age: "just now", "15m ago", "6h 00m ago". */
export function ago(iso: string, now: number): string {
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return "";
  if (ms < 60_000) return "just now";
  return `${span(ms).replace(/ \d\ds$/, "")} ago`;
}

export type PhaseTone = "open" | "wait" | "yes" | "no" | "void";
export interface Phase {
  word: string;
  detail: string | null;
  tone: PhaseTone;
}

/** Where a market stands at `now`: one word and one line. A countdown runs to the market's own fixed times and stops. */
export function phaseOf(market: PredictMarketView, now: number): Phase {
  const to = (iso: string) => span(Date.parse(iso) - now);
  switch (market.status) {
    case "draft":
    case "open":
      // Before its picks open a market says when they do (never "Picks are closed").
      if (Date.parse(market.opensAt) > now) return { word: "Soon", detail: `Opens in ${to(market.opensAt)}`, tone: "wait" };
      return Date.parse(market.closesAt) > now ? { word: "Open", detail: `Picks close in ${to(market.closesAt)}`, tone: "open" } : { word: "Closed", detail: "Picks are closed", tone: "wait" };
    case "closed":
      return { word: "Closed", detail: `Measuring starts in ${to(market.measureFrom)}`, tone: "wait" };
    case "observing":
      return { word: "Measuring", detail: `End reading in ${to(market.observesAt)}`, tone: "wait" };
    case "awaiting_verification":
      return { word: "Checking", detail: "The end reading is in and waits for its check", tone: "wait" };
    case "resolved":
      return market.result === null ? { word: "Settled", detail: null, tone: "wait" } : { word: "Settled", detail: outcomeWords(market, market.result.side), tone: market.result.side };
    case "void":
      return { word: "Void", detail: "No complete reading came in time. Nothing is paid out.", tone: "void" };
  }
}

/**
 * What a side winning MEANS, in plain words, by its winner: "@2kprio won", "@blknoiz06 beat SOL", "SOL beat @blknoiz06". A market
 * whose labels already say it ("C makes more") keeps its label; the operator's markets are labelled plain "Yes" and "No"
 * (operator.ts wordsOf), which next to the side's own word would print "Settled Yes" and "YES Yes".
 */
export function outcomeWords(market: PredictMarketView, side: PredictSide): string {
  const label = side === "yes" ? market.yesLabel : market.noLabel;
  const subject = market.subjects[0];
  // A side that IS a player (versus a trader or a coin) is said by its player, whatever the stored label (never a
  // settled page headed "C makes more").
  const player = pickSubject(market, side) !== undefined;
  if (!player && (!/^(yes|no)$/i.test(label.trim()) || subject === undefined)) return label;
  if (subject === undefined) return label;
  const who = nameOf(subject);
  const not = side === "yes" ? "" : "did not ";
  // Who leads, liquidation and price touch: "@a earned the most", "@a got liquidated", "BTC hit $37,000".
  if (market.rules.comparator === "pick_gt_field") return `${newPickName(market)} ${side === "yes" ? "earned the most" : "did not earn the most"}`;
  if (market.rules.comparator === "liquidated") return side === "yes" ? `${who} got liquidated` : `${who} was not liquidated`;
  if (market.rules.comparator === "touches") {
    const up = market.rules.direction !== "down";
    const level = levelText(market.rules.level);
    return side === "yes" ? `${who} ${up ? "hit" : "dropped to"} ${level}` : `${who} did not ${up ? "hit" : "drop to"} ${level}`;
  }
  if (market.rules.comparator === "return_gt_asset") {
    const coin = market.subjects[1] === undefined ? "the coin" : nameOf(market.subjects[1]);
    return side === "yes" ? `${who} beat ${coin}` : `${coin} beat ${who}`;
  }
  if (market.rules.comparator === "a_gt_b") {
    const other = market.subjects[1];
    return side === "yes" || other === undefined ? `${side === "yes" ? who : "The other side"} won` : `${nameOf(other)} won`;
  }
  // "@a ended in profit", "@a did not end in profit" ("did not end up" reads as a broken sentence).
  if (market.rules.threshold === "0") return `${who} ${not}${side === "yes" ? "ended" : "end"} in profit`;
  return `${who} ${not}${side === "yes" ? "earned" : "earn"} more than $${market.rules.threshold ?? "0"}`;
}

/**
 * A side's label when it says more than the side's own word, else null: the operator's plain "Yes" and "No" printed
 * "YES Yes" in the ticket's side buttons and over the odds. The side word stays; the echo goes.
 */
export function sideLabel(market: PredictMarketView, side: PredictSide): string | null {
  const label = (side === "yes" ? market.yesLabel : market.noLabel).trim();
  return label === "" || label.toLowerCase() === side ? null : label;
}

/**
 * PLAYER VERSUS PLAYER: on a head-to-head market each side is picked as its trader, Yes the first trader, No the second; on a trader
 * vs coin market (versus_asset) Yes is the trader, No the coin. Any other market keeps its own words, else Yes and No.
 */
export const pickSubject = (market: PredictMarketView, side: PredictSide): PredictSubject | undefined =>
  (market.template === "head_to_head" || market.template === "versus_asset") && market.subjects.length === 2 ? market.subjects[side === "yes" ? 0 : 1] : undefined;
export function pickName(market: PredictMarketView, side: PredictSide): string {
  const subject = pickSubject(market, side);
  return subject === undefined ? (sideLabel(market, side) ?? (side === "yes" ? "Yes" : "No")) : nameOf(subject);
}
/** A card's one question: "Who earns more?" for two traders (their dollar profit), "Who gains more?" for a trader and a
 *  coin (each one's per cent), the market's own question otherwise. */
export const headline = (market: PredictMarketView): string =>
  market.template === "field" ? (market.group?.title ?? soloTitle(market))
  : market.template === "liquidation" || market.template === "price_touch" ? soloTitle(market)
  : pickSubject(market, "yes") === undefined ? market.question : market.template === "versus_asset" ? "Who gains more?" : "Who earns more?";

/**
 * The market's title, for the tab and a shared link: "@downsin vs @2kprio: who earns more in 15 minutes?", "@tbonepoker vs
 * BTC: who gains more in 24 hours?". A one-trader market: its short title.
 */
export function marketTitle(market: PredictMarketView): string {
  if (pickSubject(market, "yes") === undefined) return soloTitle(market);
  const span = windowWords(market.rules.windowMinutes);
  return `${pickName(market, "yes")} vs ${pickName(market, "no")}: who ${market.template === "versus_asset" ? "gains" : "earns"} more in ${span}?`;
}

/**
 * A one-trader market's card title, short, as a yes-or-no question: "@a in profit over 24h?",
 * "@a makes over $5,000.00 in 24h?". Any other market: its own question.
 */
export function soloTitle(market: PredictMarketView): string {
  const subject = market.subjects[0];
  const lasts = newSpanShort(market.rules.windowMinutes);
  // Who leads, liquidation and price touch, as a person asks them: "Will @a stay
  // #1 in 24h?", "Will @a take #1 in 24h?", "Will @a's BTC long get liquidated in 24h?", "Will BTC hit $37,000 in 24h?".
  if (market.template === "field" && subject !== undefined) return market.rules.leader === true ? `Will ${newPickName(market)} stay #1 in ${lasts}?` : `Will ${newPickName(market)} take #1 in ${lasts}?`;
  if (market.template === "liquidation" && subject !== undefined) return `Will ${nameOf(subject)}'s ${market.rules.coin ?? ""} ${market.rules.side ?? "position"} get liquidated in ${lasts}?`;
  if (market.template === "price_touch" && subject !== undefined) return `Will ${subject.name} ${market.rules.direction === "down" ? "drop to" : "hit"} ${levelText(market.rules.level)} in ${lasts}?`;
  if (market.template !== "threshold" || subject === undefined) return market.question;
  const span = windowShort(market.rules.windowMinutes);
  const threshold = market.rules.threshold;
  if (threshold === null || Number(threshold) === 0) return `${nameOf(subject)} in profit over ${span}?`;
  return `${nameOf(subject)} earns over ${usdText(threshold) ?? `$${threshold}`} in ${span}?`;
}

/** The subject by its key, for readings and results. */
export const subjectOf = (market: PredictMarketView, key: MarketSubjectKey): PredictSubject | undefined => market.subjects.find((one) => one.key === key);

/** A fraction as a signed per cent, two places: 0.0152 -> "+1.52%", "-0.07" -> "−7.00%". Null for anything not a number. */
export function percent(fraction: number | string | null | undefined): string | null {
  const n = typeof fraction === "string" ? Number(fraction) : fraction;
  if (n == null || !Number.isFinite(n)) return null;
  const body = Math.abs(n * 100).toFixed(2);
  return `${body === "0.00" ? "" : n < 0 ? "−" : "+"}${body}%`;
}

/**
 * How far a subject moved between two of its readings, as a fraction, for showing only (the side is decided exactly from
 * the stored readings, result.ts): a coin, its price return; a trader in a trader vs coin market, its account's return by
 * the frozen rule, the PnL change over the account value at the start plus half the money moved in or out. Null when it
 * cannot be told (a reading without its account value, an account that held no money).
 */
export function returnBetween(start: PredictReading, last: PredictReading): number | null {
  const p0 = Number(start.value);
  const p1 = Number(last.value);
  if (!Number.isFinite(p0) || !Number.isFinite(p1)) return null;
  if (start.subject.startsWith("px:")) return p0 > 0 ? (p1 - p0) / p0 : null;
  if (start.equity === undefined || last.equity === undefined) return null;
  const base = Number(start.equity) + Number(last.equity) - (p1 - p0);
  return Number.isFinite(base) && base > 0 ? (2 * (p1 - p0)) / base : null;
}

/** The name a subject is drawn under: "@handle" where the directory knows one, else the name PNL shows. */
export const nameOf = (subject: PredictSubject): string => (subject.handle === null ? subject.name : `@${subject.handle}`);

/** The face's seed: the X handle, else the trader's Hyperliquid address, which the app draws as that address's own
 *  generated face (face.tsx `addressSeed`) where no picture stands: two traders never wear the same initials. */
export const seedOf = (subject: PredictSubject): string => subject.handle ?? subject.key.slice(3);

/** The window a market measures, in words: "24 hours", "15 minutes". */
/** A head-to-head or trader vs coin market's question in plain terms; null for any other template. */
export function versusQuestion(market: PredictMarketView): string | null {
  if (pickSubject(market, "yes") === undefined) return null;
  const span = windowWords(market.rules.windowMinutes);
  if (market.rules.comparator === "return_gt_asset") return `Who gains more in the ${span} after picks close: ${pickName(market, "yes")}'s Hyperliquid account or ${pickName(market, "no")}'s price?`;
  if (market.rules.comparator !== "a_gt_b") return null;
  return `Who earns more on Hyperliquid in the ${span} after picks close: ${pickName(market, "yes")} or ${pickName(market, "no")}?`;
}

/** A head-to-head or trader vs coin market's rule in plain terms, from its frozen comparator and tie; null otherwise. */
export function versusRule(market: PredictMarketView): string | null {
  if (pickSubject(market, "yes") === undefined) return null;
  const a = pickName(market, "yes");
  const b = pickName(market, "no");
  const span = windowWords(market.rules.windowMinutes);
  const tie = `A tie goes to ${pickName(market, market.rules.tie)}.`;
  if (market.rules.comparator === "return_gt_asset") return `${a} wins if their account grows by a bigger per cent than ${b}'s price in the ${span} after picks close. Money moved in or out of the account never counts as profit. ${tie}`;
  if (market.rules.comparator !== "a_gt_b") return null;
  return `${a} wins if they earn more than ${b} on Hyperliquid in the ${span} after picks close: closed and open profit together, open positions at their current price. ${tie}`;
}

/** A one-trader market's rule in plain terms, from its frozen threshold, with no clock in it: the market's page names its
 *  times once, in one zone (never a UTC sentence beside a GMT+8 line). Null for any other market. */
export function soloRule(market: PredictMarketView): string | null {
  const subject = market.subjects[0];
  if (subject !== undefined && market.template === "field") {
    const pick = newPickName(market);
    const others = market.subjects.filter((one) => one.key !== market.rules.pick).map(nameOf);
    const shared = market.group === null ? "" : " Every option settles on the same readings, so at most one pays Yes.";
    return `Pays Yes if ${pick} earns more on Hyperliquid than each of ${others.join(", ")} in the ${newSpanWords(market.rules.windowMinutes)} after picks close: closed and open profit together, open positions at their current price. If two or more tie for the most, every option pays No.${shared}`;
  }
  if (subject !== undefined && market.template === "liquidation") {
    return `Pays Yes if Hyperliquid liquidates any part of ${nameOf(subject)}'s ${market.rules.coin ?? ""} ${market.rules.side ?? ""} in the ${newSpanWords(market.rules.windowMinutes)} after picks close, a partial liquidation included; No otherwise, also if they close the position themselves.`;
  }
  if (subject !== undefined && market.template === "price_touch") {
    const up = market.rules.direction !== "down";
    return `Pays Yes if ${subject.name} trades at ${levelText(market.rules.level)} or ${up ? "higher" : "lower"} on Hyperliquid's ${subject.name} perp at any moment of the ${newSpanWords(market.rules.windowMinutes)} after picks close (the five-minute candles' ${up ? "highs" : "lows"}); No otherwise.`;
  }
  if (market.template !== "threshold" || subject === undefined || market.rules.threshold === null) return null;
  const span = windowWords(market.rules.windowMinutes);
  const grows = Number(market.rules.threshold) === 0 ? "ends higher than it started" : `grows by more than ${usdText(market.rules.threshold) ?? `$${market.rules.threshold}`}`;
  return `Pays ${pickName(market, "yes")} if ${nameOf(subject)}'s all-time Hyperliquid perps PnL ${grows} over the ${span} after picks close; ${pickName(market, "no")} otherwise, a tie included.`;
}

/* The words of the new types only (field, liquidation, price_touch), private to the functions above. */
/** A field option's trader: the subject its frozen `rules.pick` names. */
const newPickName = (market: PredictMarketView): string => {
  const pick = market.subjects.find((one) => one.key === market.rules.pick);
  return pick === undefined ? "This trader" : nameOf(pick);
};
/** "hour", "4 hours", "24 hours", "7 days" ("in the hour after picks close"). */
const newSpanWords = (minutes: number): string => (minutes === 60 ? "hour" : minutes === 10_080 ? "7 days" : windowWords(minutes));
/** "1h", "4h", "24h", "7d". */
const newSpanShort = (minutes: number): string => (minutes === 10_080 ? "7d" : windowShort(minutes));
/** A price level as people write it: "37000" -> "$37,000". */
const levelText = (level: string | undefined): string => {
  const n = Number(level);
  return level === undefined || !Number.isFinite(n) ? "the level" : `$${n.toLocaleString("en-US", { maximumFractionDigits: 6 })}`;
};

/**
 * The order of the markets taking picks: a trader against a coin first (the main market), then the soonest to close, the one to pick now. A comparator for `sort`.
 */
export function openOrder(a: PredictMarketView, b: PredictMarketView): number {
  const lead = (one: PredictMarketView) => (one.template === "versus_asset" ? 0 : 1);
  return lead(a) - lead(b) || Date.parse(a.closesAt) - Date.parse(b.closesAt);
}

/** The coins a list of markets measures traders against, each once, in list order: ["BTC", "SOL"]. */
export function coinsOf(markets: readonly PredictMarketView[]): string[] {
  const out: string[] = [];
  for (const one of markets) {
    const name = one.template === "versus_asset" ? one.subjects[1]?.name : undefined;
    if (name !== undefined && !out.includes(name)) out.push(name);
  }
  return out;
}

/** US dollars short and signed, for a card's big figure: "+$412", "−$1.2k", "+$18k", "+$3.4M", "+$12.40". */
export function usdShort(n: number): string | null {
  if (!Number.isFinite(n)) return null;
  const a = Math.abs(n);
  /* A reading that did not move is a counted zero, printed the app's one way (money.ts `countedSigned`): no sign, no
     cents (a two-decimal zero reads as a figure that was not there). */
  if (a < 0.005) return countedSigned(0);
  const body = a >= 1e6 ? `${(a / 1e6).toFixed(1)}M` : a >= 1e4 ? `${Math.round(a / 1e3)}k` : a >= 1e3 ? `${(a / 1e3).toFixed(1)}k` : a >= 100 ? `${Math.round(a)}` : a.toFixed(2);
  return `${n > 0 ? "+" : "−"}$${body.replace(/\.0([kM])$/, "$1")}`;
}

/** One subject's line in a race: its measure since its start reading, at each reading (ms, value). */
export type RaceLine = { side: PredictSide; points: readonly (readonly [number, number])[] };
/** A market's race so far: a trader's PnL change in dollars, or each side's return in a trader vs coin market. */
export type Race = { unit: "USD" | "return"; lines: RaceLine[] };

/**
 * THE RACE SO FAR, from the market's stored readings only (start, interim, end; never an upstream read, never the price):
 * each subject's measure since its own start reading. Null on a market still taking picks (its window has not started),
 * before every subject has a reading after its start, and when nothing moved at all (a flat line says nothing).
 */
export function raceOf(market: PredictMarketView): Race | null {
  if (market.status === "draft" || market.status === "open" || market.status === "void") return null;
  const unit = market.rules.unit === "return" ? "return" : "USD";
  const sides: readonly PredictSide[] = market.subjects.length === 2 ? ["yes", "no"] : ["yes"];
  if (market.subjects.length > 2) return null;
  const lines: RaceLine[] = [];
  for (const [index, subject] of market.subjects.entries()) {
    const own = market.readings.filter((one) => one.subject === subject.key).sort((a, b) => Date.parse(a.readAt) - Date.parse(b.readAt));
    const start = own.find((one) => one.role === "start");
    if (start === undefined) return null;
    const points: [number, number][] = [[Date.parse(start.readAt), 0]];
    for (const one of own) {
      if (one === start || Date.parse(one.readAt) < points[0]![0]) continue;
      const value = unit === "return" ? returnBetween(start, one) : Number(one.value) - Number(start.value);
      if (value !== null && Number.isFinite(value)) points.push([Date.parse(one.readAt), value]);
    }
    if (points.length < 2) return null;
    lines.push({ side: sides[index] ?? "yes", points });
  }
  if (lines.length === 0 || lines.every((line) => line.points.every(([, value]) => value === 0))) return null;
  return { unit, lines };
}

/** Where a side stands, as a card draws it: the figure in the race's unit ("+$1.2k", "−0.70%") and its value. */
export type Stand = { text: string; value: number };

/** Where a side stands in its race now (its last reading), in the race's unit: "+$1.2k", "−0.70%". */
export function raceNow(race: Race | null, side: PredictSide): Stand | null {
  const last = race?.lines.find((line) => line.side === side)?.points.at(-1)?.[1];
  if (race === null || last === undefined) return null;
  const text = race.unit === "return" ? percent(last) : usdShort(last);
  return text === null ? null : { text, value: last };
}

/**
 * Where a side ENDED, from the stored decision (`result.values`): its PnL change, or its return in a trader vs coin
 * market, in the race's short form. The hub's list and the market's page carry the same decision, so a settled market
 * draws the same figures on both (never "Won" on the hub where the page draws "−1.52% +1.07%").
 */
export function settledNow(market: PredictMarketView, side: PredictSide): Stand | null {
  const subject = pickSubject(market, side);
  const row = subject === undefined || market.status !== "resolved" ? undefined : market.result?.values.find((one) => one.subject === subject.key);
  if (row === undefined) return null;
  const unit = market.rules.unit === "return" ? "return" : "USD";
  const value = Number(unit === "return" ? row.return : row.change);
  if (!Number.isFinite(value)) return null;
  const text = unit === "return" ? percent(value) : usdShort(value);
  return text === null ? null : { text, value };
}

/** A card's one line of time: how soon is "calm" over an hour, "soon" under it, "now" under five minutes. */
export type TimeLine = { text: string; urgency: "calm" | "soon" | "now" };
/**
 * A card's ONE line of time, in plain words (one line instead of a window chip, a dot and a countdown): "24h race · picks close in 2h 07m", "Result in 18h 20m"; nothing once settled. `titled`: the card's title
 * already says the window ("@a in profit over 24h?"), so the line does not.
 */
export function timeLine(market: PredictMarketView, now: number, titled = false): TimeLine | null {
  if (market.status === "void") return { text: "Void", urgency: "calm" };
  if (market.status === "resolved") return null;
  const opens = Date.parse(market.opensAt);
  if (opens > now) return { text: `Opens in ${span(opens - now)}`, urgency: "calm" };
  const closes = Date.parse(market.closesAt);
  if (closes > now) {
    const left = closes - now;
    const urgency = left < 5 * 60_000 ? "now" : left < 60 * 60_000 ? "soon" : "calm";
    return { text: titled ? `Picks close in ${span(left)}` : `${windowShort(market.rules.windowMinutes)} race · picks close in ${span(left)}`, urgency };
  }
  const result = Date.parse(market.observesAt);
  return { text: result - now > 60_000 ? `Result in ${span(result - now)}` : "Result soon", urgency: "calm" };
}

/** The trade window's title: the market's question, once (ref 3's "Match Winner" slot). */
export function sheetTitle(market: PredictMarketView): string {
  if (pickSubject(market, "yes") === undefined) return soloTitle(market);
  const lasts = windowShort(market.rules.windowMinutes);
  return market.template === "versus_asset" ? `Who gains more in ${lasts}?` : `Who earns more in ${lasts}?`;
}

/** A window as its short chip on a card and on the trade window's bar: "24h", "15m". */
export const windowShort = (minutes: number): string => (minutes % 60 === 0 ? `${minutes / 60}h` : `${minutes}m`);
export const windowWords = (minutes: number): string => (minutes % 1440 === 0 ? `${minutes / 1440 === 1 ? "24 hours" : `${minutes / 60} hours`}` : minutes % 60 === 0 ? `${minutes / 60} hours` : `${minutes} minutes`);

/** A side's FORM as a card draws it before its race starts: what it did in the last day, the reason a pick is a pick. */
export type FormStand = Stand & { label: string };

/**
 * What a side did in the last 24 hours, in the market's own unit (a chance alone does not say what it is a chance of):
 * a trader's PnL in dollars, as PNL's perps board ranks it; in a race against a coin, the trader's return
 * and the coin's change, so the two read in one unit. Null when nothing was stored for the side. Pure.
 */
export function formNow(market: PredictMarketView, form: FormBySubject | undefined, side: PredictSide): FormStand | null {
  const subject = pickSubject(market, side);
  const one = subject === undefined ? undefined : form?.[subject.key];
  if (one === undefined) return null;
  if (one.kind === "coin") {
    const text = percent(one.change24h);
    return text === null ? null : { text, value: one.change24h, label: "24h" };
  }
  // A trader against a coin: their 24h return, the unit the race is settled in. Without one (no account value read, or an
  // account emptied) nothing: the card keeps both chances rather than set dollars against a coin's per cent.
  if (market.rules.unit === "return") {
    const text = one.return24h === null ? null : percent(one.return24h);
    return text === null || one.return24h === null ? null : { text, value: one.return24h, label: "24h" };
  }
  const pnl = one.pnl["24h"];
  const text = pnl === null ? null : usdShort(pnl);
  return text === null || pnl === null ? null : { text, value: pnl, label: "24h PnL" };
}

/** Test dollars, whole and short, for a count of picks: "$75", "$1.2k". */
export function testDollars(n: number): string {
  return n >= 1000 ? `$${(n / 1000).toFixed(1).replace(/\.0$/, "")}k` : `$${Math.round(n)}`;
}
