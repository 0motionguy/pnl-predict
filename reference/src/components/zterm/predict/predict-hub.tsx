"use client";

import NextLink from "next/link";
import { useContext, useEffect, useMemo, useState } from "react";

import { WalletSessionContext } from "@/components/network/WalletSessionContext";

import { PREDICT_CATEGORIES, statusFilterOf, type PredictCategory, type PredictMarketView, type PredictPosition, type PredictSide, type PredictStatusFilter } from "@/lib/predict/contract";
import { liquidationGap, type FormBySubject } from "@/lib/predict/form-view";
import type { MarketPicks, PredictStats } from "@/lib/predict/stats";
import { zPath } from "@/lib/v2/z-path";

import { Face } from "../face";
import { useViewerWallet } from "../pack";
import { HeroStrip, type HeroCell } from "../hero-strip";
import { chance, coinsOf, formNow, nameOf, percent, usdShort, openOrder, phaseOf, pickName, pickSubject, raceNow, raceOf, seedOf, settledNow, soloTitle, testDollars, timeLine, type Race } from "./predict-format";
import { useYesPrice } from "./predict-live";
import { usePredictNow } from "./predict-now";
import { foldGroups, GroupCard } from "./predict-group";
import { PickKey, POSITIONS_EVENT } from "./predict-pick";
import { demoWallet, ownAddressOf, walletPositions } from "./predict-trade";

import "@/styles/zterm-ui-predict.css";

/**
 * /predict, THE PREDICT HUB (the seven categories, filters, open / closed / settled; an empty category shows no active
 * market). Every market PNL lists, as cards: who is measured against whom,
 * the price of each side, a key per side that trades from the card, and one line of time.
 *
 * Every figure is the market's own read (`PredictMarketView`): the YES price from the engine's reserves with its read
 * time, the race so far from the stored readings, the countdowns to the market's frozen times. A figure that was not
 * read draws nothing. Sample data (local screen work only, `predictFixtures`) is labelled on the page; it is never served
 * in production.
 */

const FILTERS: readonly (readonly [PredictStatusFilter, string])[] = [
  ["active", "Open"],
  ["closed", "Closed"],
  ["resolved", "Settled"],
];
const EMPTY: Record<PredictStatusFilter, string> = {
  active: "No active market",
  closed: "No closed market waiting for its result",
  resolved: "No settled market yet",
};

type CategoryPick = PredictCategory | "all";

export function PredictHub({ markets, readAt, form = {}, stats = null }: { markets: readonly PredictMarketView[]; readAt: string; form?: FormBySubject; stats?: PredictStats | null }) {
  const now = usePredictNow(readAt);
  const mine = useMyPositions();
  const [category, setCategory] = useState<CategoryPick>("all");
  const [filter, setFilter] = useState<PredictStatusFilter>("active");
  const sample = markets.some((one) => one.fixture === true);
  const counts = useMemo(() => {
    const out: Record<PredictStatusFilter, number> = { active: 0, closed: 0, resolved: 0 };
    for (const one of markets) {
      const f = statusFilterOf(one.status);
      if (f !== null) out[f] += 1;
    }
    return out;
  }, [markets]);
  const inCategory = (one: PredictMarketView) => category === "all" || one.category === category;
  const shown = markets.filter((one) => statusFilterOf(one.status) === filter && inCategory(one));
  // The open markets: a trader against a coin first (his main format), then the soonest to close (`openOrder`).
  if (filter === "active") shown.sort(openOrder);
  const categoryWord = category === "all" ? null : (PREDICT_CATEGORIES.find((one) => one.id === category)?.label ?? null);
  // A category is a filter only once it holds a market; one category alone is no choice, so the row stands from two.
  const held = PREDICT_CATEGORIES.filter((one) => markets.some((m) => m.category === one.id));
  // The header names what is on the board: every coin a trader is measured against, once listed ("BTC or SOL").
  const coins = coinsOf(markets);

  return (
    <div className="pd">
      {/* One header that says what Predict is and does, and once, in plain words, what the money is; the shell draws the word PREDICT over it on a desk. */}
      <header className="pd-head">
        {/* On a phone the shell's bar says PNL, never the screen's name: the page says it, once. */}
        <b className="pk-disp pd-name" aria-hidden="true">
          Predict
        </b>
        <h1 className="pd-t">{heading(markets, coins)}</h1>
        <p className="pd-sub">
          Test dollars on Solana Devnet
          {sample ? <span className="pd-fx" title="Invented markets for screen work; never served on pnl.meme">Sample data</span> : null}
        </p>
      </header>

      {/* The board's figures in the app's metric strip, as on its other pages: counts of the markets listed and of the booked picks, in test dollars. */}
      <HeroStrip cells={hubCells(counts, stats)} label="Predict's figures" />

      <HowItWorks />

      <div className="pd-bar">
        {held.length < 2 ? <span /> : (
          <span className="pk-seg pd-seg" role="group" aria-label="Category">
            {([["all", "All"], ...held.map((one) => [one.id, one.label] as const)] as const).map(([key, word]) => (
              <button key={key} type="button" className={key === category ? "on" : undefined} aria-pressed={key === category} onClick={() => setCategory(key)}>
                {word}
              </button>
            ))}
          </span>
        )}
        <span className="pk-seg pd-seg" role="group" aria-label="Status">
          {FILTERS.map(([key, word]) => (
            <button key={key} type="button" className={key === filter ? "on" : undefined} aria-pressed={key === filter} onClick={() => setFilter(key)}>
              {word}
              {counts[key] === 0 ? null : <b className="pd-cnt">{counts[key].toLocaleString("en-US")}</b>}
            </button>
          ))}
        </span>
      </div>

      {shown.length === 0 ? (
        <p className="pd-none" role="status">
          {EMPTY[filter]}
          {categoryWord === null ? "." : ` in ${categoryWord}.`}
        </p>
      ) : (
        <ul className="pd-grid">
          {/* A field's options fold into one card (predict-group.tsx). */}
          {foldGroups(shown).map((item) =>
            item.kind === "group" ? (
              <li key={`group:${item.group.key}`}>
                <GroupCard group={item.group} now={now} form={form} picks={stats?.byMarket} />
              </li>
            ) : (
              <li key={item.market.id}>
                <MarketCard market={item.market} now={now} mine={mine.get(item.market.id)?.side ?? null} form={form} picks={stats?.byMarket[item.market.id] ?? null} />
              </li>
            ),
          )}
        </ul>
      )}
    </div>
  );
}

/**
 * The hub's strip: what is listed and what was picked. Every figure is a count of stored rows; the picks are booked trades
 * in Devnet test dollars, said on the cell (never volume in money). A figure not read keeps its place empty.
 */
export function hubCells(counts: Record<PredictStatusFilter, number>, stats: PredictStats | null): HeroCell[] {
  // A cell with no figure is left out, never drawn empty.
  const cells: HeroCell[] = [
    { l: "taking picks", v: counts.active.toLocaleString("en-US"), why: "Markets taking picks now" },
    { l: "picks", v: stats === null ? null : stats.total.picks.toLocaleString("en-US"), why: "Booked picks, every market" },
    { l: "test $ picked", v: stats === null ? null : testDollars(stats.total.dollars), why: "Devnet test dollars put into picks: no value, not volume" },
    { l: "settled", v: counts.resolved.toLocaleString("en-US"), why: "Markets decided from PNL's stored readings" },
    { l: "live races", v: counts.closed.toLocaleString("en-US"), why: "Picks closed, the race is being measured" },
    { l: "test $ paid out", v: stats === null ? null : testDollars(stats.total.paid), why: "Devnet test dollars paid to winning picks" },
  ];
  return cells.filter((cell) => cell.v !== null);
}

/**
 * HOW IT WORKS, in three moves: pick a side, watch the race, collect. In the app's leaning display figures on glass,
 * one line each.
 */
function HowItWorks() {
  const steps: readonly (readonly [string, string, string])[] = [
    ["Pick who wins", "Buy the side you back.", "The % on its key is the crowd's chance for it."],
    ["Watch the race", "Picks close, then the clock runs.", "Real Hyperliquid PnL and prices, live, for 24 hours or a 15-minute round."],
    ["Winners collect", "Each winning share pays $1.", "Claim on the market's page. Test dollars, free to try."],
  ];
  return (
    <ol className="pd-how3" aria-label="How Predict works">
      {steps.map(([title, line, more], i) => (
        <li key={title}>
          <b className="pk-disp pd-how3-n" aria-hidden="true">
            {i + 1}
          </b>
          <span className="pd-how3-t">
            <b>{title}</b>
            <span>
              {line} {more}
            </span>
          </span>
        </li>
      ))}
    </ol>
  );
}

/**
 * The visitor's picks by market id: the signed-in wallet's (a Solana session wallet) and this browser's demo wallet's, so a
 * pick bought with either shows on its card; never makes a wallet. Read on mount, and again when a trade window
 * books a trade (its `POSITIONS_EVENT`), right away and a few seconds later, since the positions read can trail the
 * booking. Empty while unread or on a fail.
 */
export function useMyPositions(): ReadonlyMap<string, PredictPosition> {
  const [mine, setMine] = useState<ReadonlyMap<string, PredictPosition>>(() => new Map());
  const own = ownAddressOf({ signedIn: useContext(WalletSessionContext)?.signedIn === true, wallet: useViewerWallet() });
  useEffect(() => {
    let live = true;
    const read = async () => {
      try {
        const demo = (await demoWallet({ make: false }))?.address ?? null;
        const addresses = [...new Set([own, demo].filter((one): one is string => one !== null))];
        if (addresses.length === 0) return;
        const all = (await Promise.all(addresses.map((address) => walletPositions(address)))).flat();
        // A market's open holding wins over a closed one of the same market.
        const byMarket = new Map<string, PredictPosition>();
        for (const one of all) if (!byMarket.has(one.market) || one.status === "open") byMarket.set(one.market, one);
        if (live) setMine(byMarket);
      } catch {
        // No pick shown is the honest answer when the read fails.
      }
    };
    void read();
    let later: ReturnType<typeof setTimeout> | null = null;
    const again = () => {
      void read();
      if (later !== null) clearTimeout(later);
      later = setTimeout(() => void read(), 3_000);
    };
    window.addEventListener(POSITIONS_EVENT, again);
    return () => {
      live = false;
      window.removeEventListener(POSITIONS_EVENT, again);
      if (later !== null) clearTimeout(later);
    };
  }, [own]);
  return mine;
}

/**
 * One market as a card, PLAYER VERSUS PLAYER: who wins, who will make more money. The pair as its title, which opens the market's page for
 * whoever wants the details; each side's face with its chance, in its colour; once the race runs, each side's result so
 * far in that slot and the race drawn under it; a key per side that opens the trade window on it; one line of time.
 */
export function MarketCard({
  market,
  now,
  mine = null,
  own = false,
  form,
  picks = null,
}: {
  market: PredictMarketView;
  now: number;
  mine?: PredictSide | null;
  /** On the market's own page: its title is the page's heading, never a link to itself. */
  own?: boolean;
  /** Each side's last day (form.ts): drawn in the figure slot until the race starts. */
  form?: FormBySubject;
  /** The picks this market took (stats.ts), said in the card's foot. */
  picks?: MarketPicks | null;
}) {
  const phase = phaseOf(market, now);
  const href = zPath(`/v2/predict/${encodeURIComponent(market.slug)}`);
  const open = (market.status === "open" || market.status === "draft") && Date.parse(market.opensAt) <= now && Date.parse(market.closesAt) > now;
  const won = market.status === "resolved" ? (market.result?.side ?? null) : null;
  const pvp = pickSubject(market, "yes") !== undefined;
  // A one-trader market (in profit over 24h?) wears its trader's face beside its short title.
  // A one-subject market (in profit over 24h?, liquidated?, BTC hits?) wears its subject's face; a field option its pick's.
  const solo = pvp ? undefined : market.template === "field" ? market.subjects.find((one) => one.key === market.rules.pick) : market.subjects[0];
  const title = pvp ? `${pickName(market, "yes")} vs ${pickName(market, "no")}` : soloTitle(market);
  const time = timeLine(market, now, solo !== undefined);
  const race = raceOf(market);
  return (
    <article className="pd-card" data-tone={phase.tone} data-pvp={pvp ? "" : undefined} aria-label={title}>
      {own ? (
        <h1 className="pd-card-h">
          {solo === undefined ? null : <Face h={seedOf(solo)} src={solo.face} s={28} />}
          <b className="pd-card-t">{title}</b>
        </h1>
      ) : (
        <NextLink prefetch={false} href={href} className="pd-card-h" aria-label={`Details: ${title}`}>
          {solo === undefined ? null : <Face h={seedOf(solo)} src={solo.face} s={28} />}
          <b className="pd-card-t">{title}</b>
          <i className="pd-info" aria-hidden="true">
            i
          </i>
        </NextLink>
      )}

      <Chances market={market} won={won} race={pvp ? race : null} form={form} />
      {/* The race is drawn while it runs; a settled card says how it ended in figures, the same on the hub and the page. */}
      {race === null || won !== null ? null : <RaceStrip race={race} />}

      {/* On the market's own page the ticket in the rail is the one place to pick (never two keys far apart in the head
          and the same two again in the ticket). */}
      {own ? null : (
        <div className="pd-pks" data-picked={mine ?? undefined}>
          <PickKey market={market} side="yes" now={now} open={open} won={won} mine={mine === "yes"} />
          <PickKey market={market} side="no" now={now} open={open} won={won} mine={mine === "no"} />
        </div>
      )}

      {time === null && (picks === null || picks.picks === 0) ? null : (
        <footer className="pd-card-f">
          {time === null ? <span /> : (
            <span className="pd-ph" data-urgency={time.urgency}>
              {time.text}
            </span>
          )}
          {picks === null || picks.picks === 0 ? null : (
            <span className="pd-vol" title="Booked picks in this market, in Devnet test dollars">
              {picks.picks.toLocaleString("en-US")} {picks.picks === 1 ? "pick" : "picks"} · {testDollars(picks.dollars)}
            </span>
          )}
        </footer>
      )}
    </article>
  );
}

/**
 * Each side's face with its chance, in its side's colour ("85% ... 15%"). Once the race runs (picks closed,
 * readings stored) the slot says where each side stands instead: its PnL so far, or its return in a trader vs coin market,
 * signed, still in its side's colour (green and red there would mean both "losing" and "the red side"); the side
 * behind dims. Settled, the slot keeps the figure the decision stored and the loser dims, on the hub and the market's page
 * alike. A one-trader card keeps its chances and the split under them; settled, the winning side's word stands in its
 * slot. Each figure sizes itself to its slot (`--n`, zterm-ui-predict.css), so two never meet.
 */
/**
 * The hub's one line, a short header that says what Predict does: what can be bet on, from the kinds of market on the
 * board: "Bet on traders: who earns more, who tops the board, who gets liquidated".
 */
function heading(markets: readonly PredictMarketView[], coins: readonly string[]): string {
  const has = (template: PredictMarketView["template"]) => markets.some((one) => one.template === template);
  const parts = ["who earns more"];
  if (coins.length > 0) parts.push(`who beats ${coins.join(" or ")}`);
  if (has("field")) parts.push("who tops the board");
  if (has("liquidation")) parts.push("who gets liquidated");
  return `Bet on traders: ${parts.join(", ")}`;
}

/** A figure's sign for its colour: "up", "dn", or nothing for zero and for a figure that is no profit (a chance). */
const signOf = (stand: { value: number } | null): "up" | "dn" | undefined => (stand === null || stand.value === 0 ? undefined : stand.value > 0 ? "up" : "dn");

function Chances({ market, won, race, form }: { market: PredictMarketView; won: PredictSide | null; race: Race | null; form?: FormBySubject }) {
  const yes = useYesPrice(market);
  const shown = market.status === "void" ? null : yes;
  const pvp = pickSubject(market, "yes") !== undefined;
  const stand = (one: PredictSide) => (won !== null ? settledNow(market, one) : raceNow(race, one));
  const [a, b] = [stand("yes"), stand("no")];
  const lead: PredictSide | null = won !== null || a === null || b === null || a.value === b.value ? null : a.value > b.value ? "yes" : "no";
  // Before the race: what each side did in its last day (a chance alone does not say what it is a chance of); the
  // chance moves onto each side's key. Without a stored figure the slot keeps the chance, as it always did.
  // Both sides' or neither (a trader with no stored return beside BTC's "−1.23%" put a chance against a return).
  const pair = won === null && race === null && pvp ? ([formNow(market, form, "yes"), formNow(market, form, "no")] as const) : null;
  const both = pair !== null && pair[0] !== null && pair[1] !== null;
  const formed = (one: PredictSide) => (both ? pair![one === "yes" ? 0 : 1] : null);
  const side = (one: PredictSide) => {
    const subject = pickSubject(market, one);
    const stands = one === "yes" ? a : b;
    const word = subject === undefined && won === one;
    const lastDay = stands === null ? formed(one) : null;
    const figure =
      stands !== null ? stands.text : lastDay !== null ? lastDay.text : won !== null ? (won !== one ? null : word ? pickName(market, one) : "Won") : shown === null ? null : chance(one === "yes" ? shown : 1 - shown);
    // What the figure is, in two words under it: the last day, the race so far, the final, or the chance.
    const label = stands !== null ? (won !== null ? "final" : "in race") : lastDay !== null ? lastDay.label : won === null && figure !== null ? "chance" : null;
    return (
      <span className="pd-cs" data-side={one} data-won={won === null ? undefined : won === one ? "won" : "lost"} data-lead={lead === null ? undefined : lead === one ? "lead" : "trail"}>
        {subject !== undefined ? <Face h={seedOf(subject)} src={subject.face} s={56} /> : word ? null : <b className="pd-cs-w">{pickName(market, one)}</b>}
        <span className="pd-cs-f">
          {/* A profit or a return wears its sign's colour in every state, as everywhere on PNL ("+$1.3k" in the red side
              would read as a loss, "−$33k" in blue as a gain). The side is the ring round its face; the side
              behind dims. A chance has no sign and keeps its side's colour. */}
          <b className="pd-pc" data-sign={signOf(stands ?? lastDay)} style={{ ["--n" as string]: Math.max(1, (figure ?? "").length) }}>
            {figure}
          </b>
          {label === null || (!pvp && label === "chance") ? null : <span className="pd-cs-l">{label}</span>}
        </span>
      </span>
    );
  };
  // A one-trader market keeps Yes and No with their chances; its trader's last day stands under them. So does a trader
  // against a coin whose return could not be worked out, in dollars on a line of its own.
  const facts = won !== null ? [] : !pvp ? soloFacts(market, form) : market.rules.unit === "return" && pair !== null && !both ? dayOf(market, form) : [];
  return (
    <div className="pd-cr">
      {side("yes")}
      {side("no")}
      {pvp ? null : (
        <span className="pd-split" aria-hidden="true" style={{ ["--yes" as string]: won === null ? (shown ?? 0.5) : won === "yes" ? 1 : 0 }}>
          <i />
        </span>
      )}
      {facts.map((fact) => (
        <p key={fact.label} className="pd-cs-solo">
          <span>{fact.label}</span>
          <b data-sign={fact.sign}>{fact.text}</b>
        </p>
      ))}
    </div>
  );
}

type Fact = { label: string; text: string; sign?: "up" | "dn" };

/** The trader of a trader-vs-coin market: their last day in dollars, and an emptied account said as one. */
function dayOf(market: PredictMarketView, form: FormBySubject | undefined): Fact[] {
  const subject = pickSubject(market, "yes");
  const one = subject === undefined ? undefined : form?.[subject.key];
  if (subject === undefined || one?.kind !== "trader" || one.pnl["24h"] === null) return [];
  const day = one.pnl["24h"];
  const out: Fact[] = [{ label: `${nameOf(subject)} last 24h`, text: usdShort(day) ?? "–", sign: day > 0 ? "up" : day < 0 ? "dn" : undefined }];
  if (one.accountValue !== null && one.accountValue <= 0) out.push({ label: "Their account now", text: "Empty" });
  return out;
}

/** A price as the venue prints it: whole dollars over a thousand, cents under it. */
export const priceWords = (px: number): string => (px >= 1000 ? Math.round(px).toLocaleString("en-US") : px >= 1 ? px.toFixed(2) : px.toPrecision(4));

/**
 * What a one-subject market's card says in figures under its Yes and No: a trader's last day; on a liquidation market the position at stake and how deep it is in loss; on a
 * price market where the coin stands and how far the level is. Stored figures only (form.ts); a figure nobody read is left out.
 */
export function soloFacts(market: PredictMarketView, form: FormBySubject | undefined): Fact[] {
  const subject = market.template === "field" ? market.subjects.find((one) => one.key === market.rules.pick) : market.subjects[0];
  const one = subject === undefined ? undefined : form?.[subject.key];
  const sign = (n: number): Fact["sign"] => (n > 0 ? "up" : n < 0 ? "dn" : undefined);
  if (subject === undefined || one === undefined) return [];
  if (market.template === "liquidation" && one.kind === "trader") {
    const at = one.positions.find((p) => p.coin.replace(/^[a-z]+:/, "") === market.rules.coin && p.side === market.rules.side);
    if (at === undefined) return [{ label: `${market.rules.coin ?? ""} ${market.rules.side ?? ""} now`, text: "Closed" }];
    const out: Fact[] = [];
    const size = at.valueUsd === null ? null : usdShort(Math.abs(at.valueUsd));
    if (size !== null) out.push({ label: `${at.coin.replace(/^[a-z]+:/, "")} ${at.side} at stake`, text: size.replace(/^[+−]/, "") });
    if (at.unrealizedPnl !== null) out.push({ label: "Open PnL on it", text: usdShortOr(at.unrealizedPnl), sign: sign(at.unrealizedPnl) });
    // Where it is liquidated and how far the price is from it: the numbers that make this market readable.
    const gap = liquidationGap(at);
    if (gap !== null && at.liquidationPx != null) out.push({ label: `Liquidated at $${priceWords(at.liquidationPx)}`, text: `${percent(gap) ?? "–"} away` });
    return out;
  }
  if (market.template === "price_touch" && one.kind === "coin") {
    const level = Number(market.rules.level);
    const out: Fact[] = [{ label: `${one.asset} now`, text: `$${one.price.toLocaleString("en-US", { maximumFractionDigits: one.price >= 1000 ? 0 : 2 })}` }];
    if (Number.isFinite(level) && level > 0) {
      const gap = level / one.price - 1;
      out.push({ label: `Move to $${level.toLocaleString("en-US")}`, text: percent(gap) ?? "–", sign: sign(gap) });
    }
    return out;
  }
  if (one.kind === "trader" && one.pnl["24h"] !== null) return [{ label: `${nameOf(subject)} last 24h`, text: usdShortOr(one.pnl["24h"]), sign: sign(one.pnl["24h"]) }];
  return [];
}

/**
 * THE RACE, drawn without a word: each side's line since its
 * start on one shared scale, a hairline at zero, a dot where each stands now. Stored readings only; never on a card still
 * taking picks, never a flat line (`raceOf`). The figures above it say the same in words.
 */
function RaceStrip({ race }: { race: Race }) {
  const all = race.lines.flatMap((line) => line.points);
  const t0 = Math.min(...all.map(([t]) => t));
  const t1 = Math.max(...all.map(([t]) => t));
  const lo = Math.min(0, ...all.map(([, v]) => v));
  const hi = Math.max(0, ...all.map(([, v]) => v));
  const H = 28;
  const PAD = 4;
  const x = (t: number) => (t1 === t0 ? 100 : ((t - t0) / (t1 - t0)) * 100);
  const y = (v: number) => (hi === lo ? H / 2 : PAD + (1 - (v - lo) / (hi - lo)) * (H - 2 * PAD));
  return (
    <div className="pd-race" aria-hidden="true">
      <svg viewBox={`0 0 100 ${H}`} preserveAspectRatio="none">
        <line x1="0" x2="100" y1={y(0)} y2={y(0)} />
        {race.lines.map((line) => (
          <polyline key={line.side} data-side={line.side} points={line.points.map(([t, v]) => `${x(t).toFixed(2)},${y(v).toFixed(2)}`).join(" ")} />
        ))}
      </svg>
      {race.lines.map((line) => {
        const [t, v] = line.points.at(-1)!;
        // In per cent of the strip, so a page can draw it taller (the market page's head, zterm-ui-predict.css).
        return <i key={line.side} data-side={line.side} style={{ left: `${x(t)}%`, top: `${((y(v) / H) * 100).toFixed(2)}%` }} />;
      })}
    </div>
  );
}

/** A trader's face beside their name on the market page's chance card, at the card's size (the picture it loaded). */
function faceOf(market: PredictMarketView, side: PredictSide) {
  const subject = pickSubject(market, side);
  return subject === undefined ? null : <Face h={seedOf(subject)} src={subject.face} s={44} />;
}

/** The two sides with their price, on one split line. Nothing at all when no price was read; a settled market shows
 *  which side won instead of a price. */
export function Odds({ market, big = false }: { market: PredictMarketView; big?: boolean }) {
  const won = market.status === "resolved" ? (market.result?.side ?? null) : null;
  const yes = useYesPrice(market);
  if (market.status === "void") return null;
  if (won === null && yes === null) return null;
  return (
    <div className={big ? "pd-odds pd-odds-big" : "pd-odds"} data-won={won ?? undefined} data-pvp={pickSubject(market, "yes") === undefined ? undefined : ""}>
      {/* Each side: its words over its figure (the chance, or "Won" once settled). */}
      <span className="pd-side" data-side="yes">
        <span className="pd-sl">
          {faceOf(market, "yes")}
          {pickName(market, "yes")}
        </span>
        <b>{won === null ? (yes === null ? null : chance(yes)) : won === "yes" ? "Won" : null}</b>
      </span>
      <span className="pd-side" data-side="no">
        <span className="pd-sl">
          {faceOf(market, "no")}
          {pickName(market, "no")}
        </span>
        <b>{won === null ? (yes === null ? null : chance(1 - yes)) : won === "no" ? "Won" : null}</b>
      </span>
      <span className="pd-split" aria-hidden="true" style={{ ["--yes" as string]: won === null ? (yes ?? 0.5) : won === "yes" ? 1 : 0 }}>
        <i />
      </span>
    </div>
  );
}

/** A dollar figure short and signed, or a dash where it does not print. */
const usdShortOr = (n: number): string => usdShort(n) ?? "–";
