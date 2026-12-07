import "server-only";

import type { PredictDecision, PredictEvidence, PredictMarket } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import {
  groupOf,
  isAssetKey,
  isMarketSubjectKey,
  isSubjectKey,
  PREDICT_CATEGORY_IDS,
  PREDICT_NETWORK,
  PREDICT_PROGRAM_ID,
  PREDICT_STATUSES,
  PREDICT_TEMPLATES,
  statusFilterOf,
  TEST_USDC_MINT,
  type PredictCategory,
  type PredictIndex,
  type PredictIndexEntry,
  type PredictMarketView,
  type PredictReading,
  type PredictResult,
  type PredictRules,
  type PredictSide,
  type PredictStatus,
  type PredictStatusFilter,
  type PredictSubject,
  type PredictTemplate,
  type SubjectKey,
} from "@/lib/predict/contract";

/**
 * PREDICT'S STORED MARKETS: what the hub, the market page, the index and the trade calls read about a market.
 * Postgres only: this module imports no chain code, so the read-only web processes (which hold no keys and no node)
 * can serve every public read, and a read never becomes an upstream call.
 */

export type MarketRow = PredictMarket;

/** A market by its id or its slug (the trade calls accept either; both are lowercase, URL-safe and unique). */
export async function marketRowOf(idOrSlug: string): Promise<MarketRow | null> {
  return db().predictMarket.findFirst({ where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] } });
}

/** Picks are open: listed open, past its opening, before its close. The chain's own end is checked by the caller. */
export const picksOpen = (row: Pick<MarketRow, "status" | "opensAt" | "closesAt">, now: Date): boolean =>
  row.status === "open" && now.getTime() >= row.opensAt.getTime() && now.getTime() < row.closesAt.getTime();

const asStatus = (value: string): PredictStatus => ((PREDICT_STATUSES as readonly string[]).includes(value) ? (value as PredictStatus) : "draft");
const asCategory = (value: string): PredictCategory => ((PREDICT_CATEGORY_IDS as readonly string[]).includes(value) ? (value as PredictCategory) : PREDICT_CATEGORY_IDS[0]);
/** A stored template the screens know, or head_to_head: an unknown value (a later build's) is never passed on as is. */
export const asTemplate = (value: string): PredictTemplate => ((PREDICT_TEMPLATES as readonly string[]).includes(value) ? (value as PredictTemplate) : "head_to_head");
const asSide = (value: string): PredictSide => (value === "yes" ? "yes" : "no");

/** A trader's X picture at the size the card draws it (the card's 56 px ring shows X's 48 px `_normal` copy soft at
 *  2x). X serves every profile picture at `_400x400` beside `_normal`, so that copy is asked for; any other link is kept. */
export function sharpFace(url: string | null): string | null {
  if (url === null || !/^https:\/\/pbs\.twimg\.com\/profile_images\/[^?#]+_normal\.(?:jpe?g|png|gif|webp)$/i.test(url)) return url;
  return url.replace(/_normal(\.[a-z]+)$/i, "_400x400$1");
}

function subjectsOf(value: unknown): PredictSubject[] {
  if (!Array.isArray(value)) return [];
  const out: PredictSubject[] = [];
  for (const item of value) {
    if (item === null || typeof item !== "object") continue;
    const row = item as Record<string, unknown>;
    if (typeof row.key !== "string") continue;
    const text = (field: string): string | null => (typeof row[field] === "string" && row[field] !== "" ? (row[field] as string) : null);
    // A coin (versus_asset): its ticker is its name, whatever the row says.
    if (isAssetKey(row.key)) out.push({ kind: "asset", key: row.key, name: row.key.slice("px:".length) as "BTC" | "SOL", handle: null, face: text("face"), page: null });
    else if (isSubjectKey(row.key)) out.push({ kind: "trader", key: row.key, name: text("name") ?? row.key, handle: text("handle"), face: sharpFace(text("face")), page: text("page") });
  }
  return out;
}

const beneficiariesOf = (value: unknown): SubjectKey[] => (Array.isArray(value) ? value.filter((key): key is SubjectKey => typeof key === "string" && isSubjectKey(key)) : []);

/** An evidence row as the screens read it: everything but the raw answer. */
export type EvidenceView = Pick<PredictEvidence, "id" | "subject" | "observation" | "role" | "sourceAt" | "readAt" | "value" | "sha256">;
const EQUITY = ":equity";
/** What a screen asks of a stored reading: never the raw answer (about 25 KB each, a reading every 15 minutes); the page
 *  shows each one's fingerprint. */
const EVIDENCE_SELECT = { id: true, subject: true, observation: true, role: true, sourceAt: true, readAt: true, value: true, sha256: true } as const;

/** The markets whose hub card draws its race from stored readings (predict-format `raceOf`):
 *  the window runs and no result is in. An open market has no race yet; a settled card shows its result. */
const RACING: readonly PredictStatus[] = ["closed", "observing", "awaiting_verification"];
/** The most observations a card's race takes per market: the first, the newest and evenly spaced ones between. A 24h
 *  market stores one every 15 minutes (96, twice over for a trader's account value), which the hub never sends whole. */
export const RACE_POINTS = 24;

/**
 * At most `most` of a market's observations, the first and the newest always, evenly spaced between, each with every row
 * of that observation: both subjects read in the same minute share it (`interim:<minute>`), and a trader's account value
 * (`<observation>:equity`) stays beside its PnL. Pure; the rows keep their order.
 */
export function thinRace<T extends Pick<EvidenceView, "observation" | "sourceAt">>(rows: readonly T[], most: number = RACE_POINTS): T[] {
  const base = (observation: string): string => (observation.endsWith(EQUITY) ? observation.slice(0, -EQUITY.length) : observation);
  const first = new Map<string, number>();
  for (const row of rows) {
    const key = base(row.observation);
    const at = row.sourceAt.getTime();
    if (!(first.get(key)! <= at)) first.set(key, at);
  }
  const order = [...first.entries()].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([key]) => key);
  if (order.length <= most) return [...rows];
  const keep = new Set<string>();
  for (let i = 0; i < most; i += 1) keep.add(order[Math.round((i * (order.length - 1)) / (most - 1))]!);
  return rows.filter((row) => keep.has(base(row.observation)));
}

function readingOf(row: EvidenceView, equity: ReadonlyMap<string, string>): PredictReading | null {
  if (!isMarketSubjectKey(row.subject) || row.observation.endsWith(EQUITY)) return null;
  const role = row.role === "start" || row.role === "end" ? row.role : "interim";
  // A trader in a versus_asset market: its account value, read from the same answer, stored beside the PnL.
  const value = equity.get(`${row.subject} ${row.observation}${EQUITY}`);
  return {
    subject: row.subject,
    role,
    sourceAt: row.sourceAt.toISOString(),
    readAt: row.readAt.toISOString(),
    value: row.value,
    ...(value === undefined ? {} : { equity: value }),
    sha256: row.sha256,
    evidenceId: row.id,
    provisional: role === "interim",
  };
}

function readingsOf(evidence: readonly EvidenceView[]): PredictReading[] {
  const equity = new Map(evidence.filter((row) => row.observation.endsWith(EQUITY)).map((row) => [`${row.subject} ${row.observation}`, row.value]));
  return evidence.map((row) => readingOf(row, equity)).filter((reading): reading is PredictReading => reading !== null);
}

function resultOf(decision: PredictDecision | null): PredictResult | null {
  if (decision === null) return null;
  const values = Array.isArray(decision.values)
    ? (decision.values as unknown[]).flatMap((item) => {
        if (item === null || typeof item !== "object") return [];
        const row = item as Record<string, unknown>;
        return typeof row.subject === "string" && isMarketSubjectKey(row.subject) && typeof row.start === "string" && typeof row.end === "string" && typeof row.change === "string"
          ? [{ subject: row.subject, start: row.start, end: row.end, change: row.change, ...(typeof row.return === "string" ? { return: row.return } : {}) }]
          : [];
      })
    : [];
  return {
    side: asSide(decision.side),
    decidedAt: decision.decidedAt.toISOString(),
    evidenceVersion: decision.evidenceVersion,
    values,
    // The resolve transaction is named only once it finalized.
    signature: decision.resolvedAt !== null ? decision.resolveSignature : null,
  };
}

/**
 * The YES price the screens draw: the worker's newest read, or, for a market on chain the worker has not read yet, the
 * price it was created at, dated at its opening (the contract: null only before the market is on chain). The first read
 * can come one to three minutes after the opening, and the market page would draw no chance and no chart meanwhile
 * while the ticket already quoted.
 */
export function priceOf(row: Pick<MarketRow, "priceYes" | "priceReadAt" | "yesMint" | "createSignature" | "initialPriceBps" | "opensAt">): PredictMarketView["price"] {
  if (row.priceYes !== null && row.priceReadAt !== null) return { yes: row.priceYes, readAt: row.priceReadAt.toISOString() };
  if (row.yesMint === null || row.createSignature === null) return null;
  return { yes: row.initialPriceBps / 10_000, readAt: row.opensAt.toISOString() };
}

/** One stored market as the screens draw it. Pure. */
export function marketViewOf(row: MarketRow, evidence: readonly EvidenceView[] = [], decision: PredictDecision | null = null): PredictMarketView {
  return {
    id: row.id,
    slug: row.slug,
    category: asCategory(row.category),
    template: asTemplate(row.template),
    round: row.round,
    question: row.question,
    yesLabel: row.yesLabel,
    noLabel: row.noLabel,
    subjects: subjectsOf(row.subjects),
    rules: row.rules as unknown as PredictRules,
    group: groupOf(row.rules),
    beneficiaries: beneficiariesOf(row.beneficiaries),
    opensAt: row.opensAt.toISOString(),
    closesAt: row.closesAt.toISOString(),
    measureFrom: row.measureFrom.toISOString(),
    observesAt: row.observesAt.toISOString(),
    resolvesAfter: row.resolvesAfter.toISOString(),
    status: asStatus(row.status),
    network: PREDICT_NETWORK,
    chain:
      row.yesMint !== null && row.noMint !== null
        ? { programId: PREDICT_PROGRAM_ID, market: row.marketAddress, marketId: row.engineMarketId.toString(), yesMint: row.yesMint, noMint: row.noMint, collateralMint: TEST_USDC_MINT }
        : null,
    price: priceOf(row),
    readings: readingsOf(evidence),
    result: resultOf(decision),
  };
}

const LIST_LIMIT = 100;
/** A draft is the operator's, never public. */
const PUBLIC_STATUSES: PredictStatus[] = ["open", "closed", "observing", "awaiting_verification", "resolved", "void"];

/** The hub's list: public markets, newest close first, optionally one category and one status group. The group is
 *  asked of the database, never filtered after the limit, so a full page of one group never hides another. A market
 *  whose window runs carries its stored readings, thinned for the card's race (`thinRace`); every other one none. */
export async function listMarkets(input: { category?: PredictCategory; filter?: PredictStatusFilter } = {}): Promise<PredictMarketView[]> {
  const statuses = input.filter === undefined ? PUBLIC_STATUSES : PUBLIC_STATUSES.filter((status) => statusFilterOf(status) === input.filter);
  const rows = await db().predictMarket.findMany({
    where: { status: { in: statuses }, ...(input.category !== undefined ? { category: input.category } : {}) },
    orderBy: [{ closesAt: "desc" }, { id: "asc" }],
    take: LIST_LIMIT,
  });
  const racing = rows.filter((row) => RACING.includes(asStatus(row.status))).map((row) => row.id);
  const [decisions, races] = await Promise.all([decisionsOf(rows.map((row) => row.id)), racesOf(racing)]);
  return rows.map((row) => marketViewOf(row, races.get(row.id) ?? [], decisions.get(row.id) ?? null));
}

/** The stored readings of the markets named, by market, each thinned for a card's race. One query. */
async function racesOf(ids: string[]): Promise<Map<string, EvidenceView[]>> {
  if (ids.length === 0) return new Map();
  const rows = await db().predictEvidence.findMany({
    where: { marketId: { in: ids } },
    orderBy: [{ sourceAt: "asc" }, { subject: "asc" }],
    select: { ...EVIDENCE_SELECT, marketId: true },
  });
  const by = new Map<string, EvidenceView[]>();
  for (const { marketId, ...row } of rows) {
    const list = by.get(marketId);
    if (list === undefined) by.set(marketId, [row]);
    else list.push(row);
  }
  for (const [id, list] of by) by.set(id, thinRace(list));
  return by;
}

/** One public market with every stored reading and its decision, or null. */
export async function marketBySlug(slug: string): Promise<PredictMarketView | null> {
  const row = await db().predictMarket.findUnique({ where: { slug } });
  if (row === null || !PUBLIC_STATUSES.includes(asStatus(row.status))) return null;
  const [evidence, decision] = await Promise.all([
    db().predictEvidence.findMany({ where: { marketId: row.id }, orderBy: [{ sourceAt: "asc" }, { subject: "asc" }], select: EVIDENCE_SELECT }),
    db().predictDecision.findUnique({ where: { marketId: row.id } }),
  ]);
  return marketViewOf(row, evidence, decision);
}

async function decisionsOf(ids: string[]): Promise<Map<string, PredictDecision>> {
  if (ids.length === 0) return new Map();
  const rows = await db().predictDecision.findMany({ where: { marketId: { in: ids } } });
  return new Map(rows.map((row) => [row.marketId, row]));
}

/** How long a settled market keeps its "View result" key on rows and pages. */
const RECENT_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * The batched index (one read feeds boards, profile, chart and Home): every market not yet settled, plus the ones
 * settled in the last week, by trader key and by declared instrument. A key that is absent has no market.
 */
export async function predictIndex(now: Date = new Date()): Promise<PredictIndex> {
  const rows = await db().predictMarket.findMany({
    where: {
      OR: [{ status: { in: ["open", "closed", "observing", "awaiting_verification"] } }, { status: { in: ["resolved", "void"] }, closesAt: { gte: new Date(now.getTime() - RECENT_MS) } }],
    },
    orderBy: [{ closesAt: "asc" }],
    take: 500,
    select: { id: true, slug: true, status: true, question: true, closesAt: true, subjects: true, instrument: true },
  });
  const byTrader: PredictIndex["byTrader"] = {};
  const byInstrument: PredictIndex["byInstrument"] = {};
  for (const row of rows) {
    const entry: PredictIndexEntry = { id: row.id, slug: row.slug, status: asStatus(row.status), question: row.question, closesAt: row.closesAt.toISOString() };
    for (const subject of subjectsOf(row.subjects)) if (subject.kind === "trader") (byTrader[subject.key] ??= []).push(entry);
    if (row.instrument !== null && row.instrument !== "") (byInstrument[row.instrument] ??= []).push(entry);
  }
  return { readAt: now.toISOString(), byTrader, byInstrument };
}
