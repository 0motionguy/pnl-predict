import {
  ASSET_FACES,
  assetKeyOf,
  PREDICT_NETWORK,
  PREDICT_PROGRAM_ID,
  TEST_USDC_MINT,
  type MarketSubjectKey,
  type PositionsAnswer,
  type PredictAsset,
  type PredictIndex,
  type PredictMarketView,
  type PredictQuote,
  type PredictRules,
  type PredictSubject,
  type SubjectKey,
} from "./contract";

/**
 * LOCAL FIXTURES FOR SCREEN WORK. Each carries `fixture: true`, which the UI prints as a label; none reaches
 * production. The hub, the market page, the ticket and the cards can be built against these without the routes.
 *
 * Every object carries `fixture: true`. The traders are invented ("Fixture trader A"), never a real person: a real
 * name beside an invented figure would read as a fact. Every figure here is invented and labelled so. Times are
 * relative to `now`, so countdowns move. In production `predictFixtures` throws: a fixture can never be served.
 */

const A: SubjectKey = "hl:0x00000000000000000000000000000000000000a1";
const B: SubjectKey = "hl:0x00000000000000000000000000000000000000b2";
const C: SubjectKey = "hl:0x00000000000000000000000000000000000000c3";

const subject = (key: SubjectKey, letter: string): PredictSubject => ({
  kind: "trader",
  key,
  name: `Fixture trader ${letter}`,
  handle: null,
  face: null,
  page: null,
});

/** A coin a trader is measured against (versus_asset). */
const coin = (asset: PredictAsset): PredictSubject => ({ kind: "asset", key: assetKeyOf(asset), name: asset, handle: null, face: ASSET_FACES[asset], page: null });

const MIN = 60_000;
const HOUR = 60 * MIN;

function headToHead(a: string, b: string, minutes: number): PredictRules {
  return {
    version: 1,
    source: "hyperliquid.portfolio",
    window: "perpAllTime",
    measure: "change",
    comparator: "a_gt_b",
    threshold: null,
    tie: "no",
    windowMinutes: minutes,
    lateReadingMinutes: 120,
    unit: "USD",
    sentence: `YES if ${a}'s all-time Hyperliquid perps PnL rises more than ${b}'s over the ${minutes === 1440 ? "24 hours" : `${minutes} minutes`} after picks close, open positions at their current price. A tie pays NO.`,
  };
}

function threshold(a: string): PredictRules {
  return {
    version: 1,
    source: "hyperliquid.portfolio",
    window: "perpAllTime",
    measure: "change",
    comparator: "gt_threshold",
    threshold: "0",
    tie: "no",
    windowMinutes: 1440,
    lateReadingMinutes: 120,
    unit: "USD",
    sentence: `YES if ${a}'s all-time Hyperliquid perps PnL is higher 24 hours after picks close than when they closed, open positions at their current price. No change pays NO.`,
  };
}

function versusAsset(a: string, asset: PredictAsset): PredictRules {
  return {
    version: 1,
    source: "hyperliquid.portfolio",
    window: "allTime",
    measure: "return",
    comparator: "return_gt_asset",
    threshold: null,
    priceSource: "hyperliquid.oracle",
    tie: "no",
    windowMinutes: 1440,
    lateReadingMinutes: 120,
    unit: "return",
    sentence: `YES if ${a}'s Hyperliquid account return (PnL change over the account value, deposits and withdrawals taken out) is greater than ${asset}'s price return over the 24 hours after picks close. A tie pays NO.`,
  };
}

const iso = (ms: number) => new Date(ms).toISOString();

function chain(n: number): PredictMarketView["chain"] {
  return {
    programId: PREDICT_PROGRAM_ID,
    market: `Fixture${n}Market1111111111111111111111111`,
    marketId: String(900_000 + n),
    yesMint: `Fixture${n}Yes11111111111111111111111111111`,
    noMint: `Fixture${n}No111111111111111111111111111111`,
    collateralMint: TEST_USDC_MINT,
  };
}

/** A stand-in proof for a sample reading: 64 hex characters drawn from the reading itself (FNV-1a), so the readings table
 *  shows what a stored proof looks like. Sample data only, labelled so on every screen; a live reading's proof is the
 *  sha256 of the raw answer PNL stored. */
function sampleProof(seed: string): string {
  let h = 2_166_136_261;
  let out = "";
  for (let i = 0; out.length < 64; i += 1) {
    for (const c of `${seed}:${i}`) h = Math.imul(h ^ c.charCodeAt(0), 16_777_619) >>> 0;
    out += h.toString(16).padStart(8, "0");
  }
  return out.slice(0, 64);
}

function reading(subjectKey: MarketSubjectKey, role: "start" | "interim" | "end", at: number, value: string, n: number, equity?: string) {
  return {
    subject: subjectKey,
    role,
    sourceAt: iso(at - 20_000),
    readAt: iso(at),
    value,
    ...(equity === undefined ? {} : { equity }),
    sha256: sampleProof(`${subjectKey}:${role}:${value}:${n}`),
    evidenceId: `fixture-evidence-${n}`,
    provisional: role === "interim",
  };
}

export interface PredictFixtures {
  markets: PredictMarketView[];
  index: PredictIndex;
  quote: PredictQuote;
  positions: PositionsAnswer;
}

/** The fixture set at `now`. Throws in production: fixtures are for local screen work only. */
export function predictFixtures(now: Date = new Date()): PredictFixtures {
  if (process.env.NODE_ENV === "production") throw new Error("Predict fixtures are never served in production");
  const t = now.getTime();
  const [a, b, c] = [subject(A, "A"), subject(B, "B"), subject(C, "C")];

  // 1. Open 24h head-to-head: picks close in 5 h 20 min.
  const openCloses = t + 5 * HOUR + 20 * MIN;
  const open: PredictMarketView = {
    id: "fixture-open-24h",
    slug: "fixture-a-vs-b-24h",
    category: "trader_vs",
    template: "head_to_head",
    round: false,
    question: "Will Fixture trader A make more than Fixture trader B on Hyperliquid perps over 24 hours?",
    yesLabel: "A makes more",
    noLabel: "B makes more or tie",
    subjects: [a, b],
    rules: headToHead(a.name, b.name, 1440),
    group: null,
    beneficiaries: [A, B],
    opensAt: iso(t - 40 * MIN),
    closesAt: iso(openCloses),
    measureFrom: iso(openCloses),
    observesAt: iso(openCloses + 24 * HOUR),
    resolvesAfter: iso(openCloses + 24 * HOUR),
    status: "open",
    network: PREDICT_NETWORK,
    chain: chain(1),
    price: { yes: 0.57, readAt: iso(t - 40_000) },
    readings: [],
    result: null,
    fixture: true,
  };

  // 2. Observing: picks closed 6 h ago, interim readings provisional.
  const obsFrom = t - 6 * HOUR;
  const observing: PredictMarketView = {
    ...open,
    id: "fixture-observing-24h",
    slug: "fixture-b-vs-c-24h",
    question: "Will Fixture trader B make more than Fixture trader C on Hyperliquid perps over 24 hours?",
    yesLabel: "B makes more",
    noLabel: "C makes more or tie",
    subjects: [b, c],
    rules: headToHead(b.name, c.name, 1440),
    group: null,
    beneficiaries: [B, C],
    opensAt: iso(obsFrom - 7 * HOUR),
    closesAt: iso(obsFrom),
    measureFrom: iso(obsFrom),
    observesAt: iso(obsFrom + 24 * HOUR),
    resolvesAfter: iso(obsFrom + 24 * HOUR),
    status: "observing",
    chain: chain(2),
    price: { yes: 0.44, readAt: iso(obsFrom) },
    readings: [
      reading(B, "start", obsFrom, "182340.51", 21),
      reading(C, "start", obsFrom, "-40211.07", 22),
      reading(B, "interim", t - 15 * MIN, "184102.90", 23),
      reading(C, "interim", t - 15 * MIN, "-38977.15", 24),
    ],
  };

  // 3. Awaiting verification: the end reading is stored, the operator has not settled.
  const awFrom = t - 25 * HOUR;
  const awaiting: PredictMarketView = {
    ...open,
    id: "fixture-awaiting-24h",
    slug: "fixture-a-up-24h",
    category: "perps",
    template: "threshold",
    question: "Will Fixture trader A end the next 24 hours up on Hyperliquid perps?",
    yesLabel: "Up",
    noLabel: "Flat or down",
    subjects: [a],
    rules: threshold(a.name),
    group: null,
    beneficiaries: [A],
    opensAt: iso(awFrom - 6 * HOUR),
    closesAt: iso(awFrom),
    measureFrom: iso(awFrom),
    observesAt: iso(awFrom + 24 * HOUR),
    resolvesAfter: iso(awFrom + 24 * HOUR),
    status: "awaiting_verification",
    chain: chain(3),
    price: { yes: 0.62, readAt: iso(awFrom) },
    readings: [reading(A, "start", awFrom, "51200.00", 31), reading(A, "end", awFrom + 24 * HOUR, "50388.42", 32)],
  };

  // 4. Resolved: YES won, claims pay.
  const reFrom = t - 2 * 24 * HOUR;
  const resolved: PredictMarketView = {
    ...open,
    id: "fixture-resolved-24h",
    slug: "fixture-c-vs-a-24h",
    question: "Will Fixture trader C make more than Fixture trader A on Hyperliquid perps over 24 hours?",
    yesLabel: "C makes more",
    noLabel: "A makes more or tie",
    subjects: [c, a],
    rules: headToHead(c.name, a.name, 1440),
    group: null,
    beneficiaries: [C, A],
    opensAt: iso(reFrom - 6 * HOUR),
    closesAt: iso(reFrom),
    measureFrom: iso(reFrom),
    observesAt: iso(reFrom + 24 * HOUR),
    resolvesAfter: iso(reFrom + 24 * HOUR),
    status: "resolved",
    chain: chain(4),
    price: { yes: 0.48, readAt: iso(reFrom) },
    readings: [
      reading(C, "start", reFrom, "-12000.00", 41),
      reading(A, "start", reFrom, "50000.00", 42),
      reading(C, "end", reFrom + 24 * HOUR, "-9500.25", 43),
      reading(A, "end", reFrom + 24 * HOUR, "51200.00", 44),
    ],
    result: {
      side: "yes",
      decidedAt: iso(reFrom + 25 * HOUR),
      evidenceVersion: 1,
      values: [
        { subject: C, start: "-12000.00", end: "-9500.25", change: "2499.75" },
        { subject: A, start: "50000.00", end: "51200.00", change: "1200.00" },
      ],
      signature: "Fixture4Resolve1111111111111111111111111111111111111111111111111",
    },
  };

  // 5. Void: no complete end reading within the two late hours.
  const voFrom = t - 3 * 24 * HOUR;
  const voided: PredictMarketView = {
    ...open,
    id: "fixture-void-24h",
    slug: "fixture-b-vs-a-24h",
    question: "Will Fixture trader B make more than Fixture trader A on Hyperliquid perps over 24 hours?",
    yesLabel: "B makes more",
    noLabel: "A makes more or tie",
    subjects: [b, a],
    rules: headToHead(b.name, a.name, 1440),
    group: null,
    beneficiaries: [B, A],
    opensAt: iso(voFrom - 6 * HOUR),
    closesAt: iso(voFrom),
    measureFrom: iso(voFrom),
    observesAt: iso(voFrom + 24 * HOUR),
    resolvesAfter: iso(voFrom + 24 * HOUR),
    status: "void",
    chain: chain(5),
    price: { yes: 0.5, readAt: iso(voFrom) },
    readings: [reading(B, "start", voFrom, "170000.00", 51), reading(A, "start", voFrom, "49000.00", 52)],
  };

  // 6. A 15-minute round, open: picks close in 4 minutes.
  const roCloses = t + 4 * MIN;
  const round: PredictMarketView = {
    ...open,
    id: "fixture-round-15m",
    slug: "fixture-a-vs-c-round",
    round: true,
    question: "Will Fixture trader A make more than Fixture trader C on Hyperliquid perps in the next 15 minutes?",
    yesLabel: "A makes more",
    noLabel: "C makes more or tie",
    subjects: [a, c],
    rules: headToHead(a.name, c.name, 15),
    group: null,
    beneficiaries: [A, C],
    opensAt: iso(roCloses - 6 * MIN),
    closesAt: iso(roCloses),
    measureFrom: iso(roCloses),
    observesAt: iso(roCloses + 15 * MIN),
    resolvesAfter: iso(roCloses + 15 * MIN),
    chain: chain(6),
    price: { yes: 0.51, readAt: iso(t - 30_000) },
  };

  // 7. Trader vs BTC, open (a featured perps trader vs BTC or SOL).
  const btc = coin("BTC");
  const sol = coin("SOL");
  const vsCoin = (id: string, slug: string, asset: PredictSubject, n: number): PredictMarketView => ({
    ...open,
    id,
    slug,
    category: "perps",
    template: "versus_asset",
    question: `Will Fixture trader A's Hyperliquid account return beat ${asset.name}'s price over the 24 hours after picks close?`,
    yesLabel: "Yes",
    noLabel: "No",
    subjects: [a, asset],
    rules: versusAsset(a.name, asset.name as PredictAsset),
    group: null,
    beneficiaries: [A],
    chain: chain(n),
  });
  const vsBtcCloses = t + 3 * HOUR + 10 * MIN;
  const vsBtc: PredictMarketView = {
    ...vsCoin("fixture-a-vs-btc-24h", "fixture-a-vs-btc-24h", btc, 7),
    opensAt: iso(t - 2 * HOUR),
    closesAt: iso(vsBtcCloses),
    measureFrom: iso(vsBtcCloses),
    observesAt: iso(vsBtcCloses + 24 * HOUR),
    resolvesAfter: iso(vsBtcCloses + 24 * HOUR),
    price: { yes: 0.46, readAt: iso(t - 50_000) },
  };

  // 8. Trader vs SOL, measuring: A up 1.5% so far (PnL +1,500 on an account of 100,000 to 101,500), SOL down 2%.
  const vsSolFrom = t - 5 * HOUR;
  const vsSol: PredictMarketView = {
    ...vsCoin("fixture-a-vs-sol-24h", "fixture-a-vs-sol-24h", sol, 8),
    opensAt: iso(vsSolFrom - 6 * HOUR),
    closesAt: iso(vsSolFrom),
    measureFrom: iso(vsSolFrom),
    observesAt: iso(vsSolFrom + 24 * HOUR),
    resolvesAfter: iso(vsSolFrom + 24 * HOUR),
    status: "observing",
    price: { yes: 0.58, readAt: iso(vsSolFrom) },
    readings: [
      reading(A, "start", vsSolFrom, "50000.00", 81, "100000.00"),
      reading(sol.key, "start", vsSolFrom, "140.00", 82),
      reading(A, "interim", t - 15 * MIN, "51500.00", 83, "101500.00"),
      reading(sol.key, "interim", t - 15 * MIN, "137.20", 84),
    ],
  };

  // 9. Trader vs BTC, settled: a trader losing 2% beats BTC losing 7%.
  const vsBtcFrom = t - 2 * 24 * HOUR;
  const vsBtcSettled: PredictMarketView = {
    ...vsCoin("fixture-a-vs-btc-settled", "fixture-a-vs-btc-settled", btc, 9),
    opensAt: iso(vsBtcFrom - 6 * HOUR),
    closesAt: iso(vsBtcFrom),
    measureFrom: iso(vsBtcFrom),
    observesAt: iso(vsBtcFrom + 24 * HOUR),
    resolvesAfter: iso(vsBtcFrom + 24 * HOUR),
    status: "resolved",
    price: { yes: 0.41, readAt: iso(vsBtcFrom) },
    readings: [
      reading(A, "start", vsBtcFrom, "50000.00", 91, "80000.00"),
      reading(btc.key, "start", vsBtcFrom, "43000.00", 92),
      reading(A, "end", vsBtcFrom + 24 * HOUR, "48400.00", 93, "78400.00"),
      reading(btc.key, "end", vsBtcFrom + 24 * HOUR, "39990.00", 94),
    ],
    result: {
      side: "yes",
      decidedAt: iso(vsBtcFrom + 25 * HOUR),
      evidenceVersion: 1,
      values: [
        { subject: A, start: "50000.00", end: "48400.00", change: "-1600", return: "-0.02" },
        { subject: btc.key, start: "43000.00", end: "39990.00", change: "-3010", return: "-0.07" },
      ],
      signature: "Fixture9Resolve1111111111111111111111111111111111111111111111111",
    },
  };

  const markets = [open, observing, awaiting, resolved, voided, round, vsBtc, vsSol, vsBtcSettled];
  const entry = (m: PredictMarketView) => ({ id: m.id, slug: m.slug, status: m.status, question: m.question, closesAt: m.closesAt });
  const byTrader: PredictIndex["byTrader"] = {};
  const byInstrument: PredictIndex["byInstrument"] = {};
  for (const m of markets) {
    if (m.status === "void") continue; // the index carries open and recently settled markets only
    for (const s of m.subjects) {
      if (s.kind === "trader") (byTrader[s.key] ??= []).push(entry(m));
      else (byInstrument[s.name] ??= []).push(entry(m));
    }
  }

  // A 25-dollar YES pick on the open market (illustrative figures: 2% fee, price 0.57 -> 0.585).
  const quote: PredictQuote = {
    action: "buy",
    market: open.id,
    side: "yes",
    amountIn: "25000000",
    tokensOut: "42291000",
    fee: "500000",
    priceBefore: 0.57,
    priceAfter: 0.585,
    impactBps: 263,
    minOut: "41868090",
    maxLoss: "25000000",
    networkCost: { lamports: 10_000, paidBy: "pnl" },
    expiresAt: iso(t + 20_000),
  };

  const positions: PositionsAnswer = {
    positions: [
      { market: open.id, slug: open.slug, question: open.question, side: "yes", tokens: "42291000", cost: "25000000", status: "open", claimable: "0" },
      { market: resolved.id, slug: resolved.slug, question: resolved.question, side: "yes", tokens: "20400000", cost: "10000000", status: "claimable", claimable: "20400000" },
      { market: observing.id, slug: observing.slug, question: observing.question, side: "no", tokens: "17500000", cost: "10000000", status: "open", claimable: "0" },
    ],
  };

  return { markets, index: { readAt: iso(t), byTrader, byInstrument, fixture: true }, quote, positions };
}
