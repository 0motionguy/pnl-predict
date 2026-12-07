"use client";

import NextLink from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { SITE_ORIGIN } from "@/content/origin";
import { track } from "@/lib/observability/posthog/track";
import { TEST_FUNDS_LABEL, type PredictMarketView, type PredictReading, type PredictSubject } from "@/lib/predict/contract";
import type { FormBySubject } from "@/lib/predict/form-view";
import type { MarketPicks, PredictStats } from "@/lib/predict/stats";
import type { PerpMarketCandles } from "@/lib/perps/market-candles";
import { zPath } from "@/lib/v2/z-path";

import { xIntentHref } from "../../z/engine-map";
import { PIc } from "../core";
import { nameOf, outcomeWords, percent, pickName, pickSubject, returnBetween, settledNow, soloRule, subjectOf, testDollars, usdText, versusQuestion, versusRule, when, whenShort, windowWords, zoneOf } from "./predict-format";
import { chartDraws, PriceChart, type PricePoint } from "./predict-chart";
import { GroupCard } from "./predict-group";
import { MarketCard, useMyPositions } from "./predict-hub";
import { usePredictNow, usePredictZone } from "./predict-now";
import { Players } from "./predict-players";
import { PredictTicket } from "./predict-ticket";

import "@/styles/zterm-ui-predict.css";

/**
 * /predict/<slug>, ONE MARKET (the rules, the source times, the evidence and the result; the engine's own limits named
 * in the rules). It opens on THE SAME CARD as the hub: its faces, its race, its keys and their trade window, beside the details on
 * a desk and first on a phone. The details are for whoever clicked to know more, and kept short. Once picks close the ticket stands under the card: what this browser holds, and the claim.
 *
 * Every figure is a stored reading of the market (`PredictMarketView.readings`): the value as Hyperliquid wrote it, when
 * Hyperliquid wrote it and when PNL read it, and the fingerprint of the raw answer PNL kept. An interim reading is marked
 * provisional and is never a result. The result is the stored decision's, never a fresh read.
 *
 * ONE DESIGN WITH THE CARD (no stack of mono-caps panels under it, no five-column timeline, no empty box where no chart
 * draws). Beside the card, each block wears
 * the card's own surface and type: the result as one sentence, the price line when it moved, the moments in one line as
 * the card's footer says its time, the share keys, and one fold for whoever wants the rules and the stored readings.
 */
export function PredictDetail({
  market,
  readAt,
  history,
  form = {},
  stats = null,
  candles = null,
  options = [],
}: {
  market: PredictMarketView;
  readAt: string;
  history: readonly PricePoint[];
  form?: FormBySubject;
  stats?: PredictStats | null;
  candles?: PerpMarketCandles | null;
  /** A field's every option, this one among them (screen.ts); empty for any other market. */
  options?: readonly PredictMarketView[];
}) {
  const now = usePredictNow(readAt);
  const mine = useMyPositions().get(market.id)?.side ?? null;
  const taking = (market.status === "open" || market.status === "draft") && Date.parse(market.closesAt) > now;
  const settledSide = market.status === "resolved" ? (market.result?.side ?? null) : null;
  // Who leads so far, from the newest provisional readings, while the race runs and until it is decided.
  const lead = market.status === "observing" || market.status === "awaiting_verification" ? leadSoFar(market, undefined) : null;
  /* While the market is not final, its stored state (price, readings, result) is read again every 30 s: the contest
     moves on screen without a reload. Stored data only, never an upstream call. */
  const router = useRouter();
  const live = market.fixture !== true && market.status !== "resolved" && market.status !== "void";
  useEffect(() => {
    if (!live) return;
    /* A tab in the background asks for nothing; it reads once when the visitor comes back to it. */
    const shown = () => document.visibilityState === "visible";
    const again = setInterval(() => {
      if (shown()) router.refresh();
    }, LIVE_EVERY_MS);
    const back = () => {
      if (shown()) router.refresh();
    };
    document.addEventListener("visibilitychange", back);
    return () => {
      clearInterval(again);
      document.removeEventListener("visibilitychange", back);
    };
  }, [live, router]);
  /* The view events, once per market page (never for a sample market). */
  useEffect(() => {
    if (market.fixture === true) return;
    track("zterm_battle_viewed", { market_id: market.id, category: market.category, status: market.status });
  }, [market.id, market.fixture, market.category, market.status]);
  useEffect(() => {
    if (market.fixture === true || settledSide === null) return;
    track("zterm_result_viewed", { market_id: market.id, result_side: settledSide });
  }, [market.id, market.fixture, settledSide]);
  return (
    <div className="pd pd-mk">
      <nav className="pd-back" aria-label="Back">
        <NextLink prefetch={false} href={zPath("/v2/predict")}>
          <span aria-hidden="true">←</span> All markets
        </NextLink>
      </nav>

      <p className="pd-sub">
        Test dollars on Solana Devnet
        {market.fixture === true ? <span className="pd-fx" title="An invented market for screen work; never served on pnl.meme">Sample data</span> : null}
      </p>

      {/* THE MATCH HEADS THE PAGE, so it is clear what the market is and how to pick: the hub's own card across the page at a match's size, its title the page's one heading, its keys the way to pick;
          then, while it runs, who leads so far in one line. */}
      <div className="pd-mk-head">
        {/* A field heads its page with the whole field, as on the hub (one row per trader, each with its chance and its
            key), this option marked; any other market with its card. */}
        {market.group !== null && market.group !== undefined && options.length > 1 ? (
          <GroupCard group={{ key: market.group.key, title: market.group.title, options: [...options] }} now={now} form={form} picks={stats?.byMarket} here={market.id} />
        ) : (
          <MarketCard market={market} now={now} mine={mine} own form={form} picks={stats?.byMarket[market.id] ?? null} />
        )}
        {/* What the match measures, in one plain sentence; a one-trader market's own rule. */}
        <p className="pd-what">{versusQuestion(market) ?? soloRule(market) ?? market.question}</p>
        {lead === null ? null : <p className="pd-lead">{lead}</p>}
      </div>

      <div className="pd-cols">
        <div className="pd-main">
          {market.result === null ? null : <Result market={market} />}
          {/* Who is playing, as they stand now: each side's PnL, its open book and its trades, the coin's candles. */}
          <Players market={market} form={form} candles={candles} />
          {/* How the price moved while picks were open, only when it draws a line (never an empty box that says
              "nothing to draw"). A settled market keeps it; a void one shows none. */}
          {market.status === "void" || !chartDraws(history) ? null : (
            <section className="pd-blk pd-price" aria-label="Price" data-past={!taking || undefined}>
              <h2 className="pd-blk-h">{market.status === "resolved" ? "How the picks priced it before the result" : "Chance over time"}</h2>
              <PriceChart history={history} name={pickName(market, "yes")} />
            </section>
          )}
        </div>
        {/* Beside them: the ticket; the moments, the share keys, the rules. */}
        <aside className="pd-aside">
          {/* The ticket stands first in the rail in every state, always visible: open, it buys and sells; after the close, what this browser holds and the claim. */}
          <PredictTicket market={market} now={now} />
          <Totals market={market} picks={stats?.byMarket[market.id] ?? null} />
          <Moments market={market} now={now} />
          {market.fixture === true || market.status === "void" ? null : <Share market={market} />}
          <HowItSettles market={market} />
        </aside>
      </div>
    </div>
  );
}

/**
 * The market's own link on X and Telegram, and a copy key (the app's share panel links). The post says the question and that it is test funds; the link opens this live market.
 */
/**
 * What a share says, by where the market stands (never the same words in every state): the question while picks
 * are open, the lead so far while it is measured, the result with both figures once settled. Figures only from the
 * stored readings; test funds always said.
 */
export function shareText(market: PredictMarketView): string {
  const funds = `On PNL, ${TEST_FUNDS_LABEL.toLowerCase()}.`;
  const versus = versusQuestion(market) === null ? null : `${pickName(market, "yes")} vs ${pickName(market, "no")}`;
  const span = windowWords(market.rules.windowMinutes);
  // Trader vs a coin is scored on returns, never on dollars.
  const vsCoin = market.rules.comparator === "return_gt_asset";
  const what = versus === null ? market.question : `${versus}, ${span} ${vsCoin ? "return" : "PnL"}.`;
  const result = market.status === "resolved" ? market.result : null;
  if (result !== null) {
    const figures = result.values.flatMap((one) => {
      const subject = market.subjects.find((s) => s.key === one.subject);
      const change = vsCoin ? percent(one.return) : usdText(one.change, true);
      return subject === undefined || change === null ? [] : [`${nameOf(subject)} ${change}`];
    });
    return `${what} Settled: ${pickName(market, result.side)} won${figures.length === 0 ? "" : ` (${figures.join(" vs ")})`}. ${funds}`;
  }
  if (market.status === "observing") {
    const lead = leadSoFar(market, "UTC");
    if (lead !== null) return `${what} ${lead.replace(/ \(read [^)]*\)/, "").replace(" Not final: the end reading decides.", " Not final yet.")} ${funds}`;
  }
  if (versus !== null && vsCoin) return `Who gains more in ${span}: ${pickName(market, "yes")}'s account or ${pickName(market, "no")}? ${funds}`;
  if (versus !== null) return `Who earns more in ${span}: ${pickName(market, "yes")} or ${pickName(market, "no")}? ${funds}`;
  return `${market.question} Pick ${pickName(market, "yes")} or ${pickName(market, "no")}. ${funds}`;
}

function Share({ market }: { market: PredictMarketView }) {
  const [copied, setCopied] = useState(false);
  const link = `${SITE_ORIGIN}/predict/${market.slug}`;
  const text = shareText(market);
  const shared = (target: "x" | "telegram" | "copy") => track("zterm_card_shared", { market_id: market.id, target });
  return (
    <section className="pd-blk pd-share" aria-label="Share this market">
      <h2 className="pd-blk-h">Share</h2>
      <span className="pk-doors">
        <a className="pk-bt" href={xIntentHref(text, link)} target="_blank" rel="noreferrer" onClick={() => shared("x")}>
          <PIc n="x-logo" s={14} />
          Post on X
        </a>
        <a className="pk-bt" href={`https://t.me/share/url?${new URLSearchParams({ url: link, text }).toString()}`} target="_blank" rel="noreferrer" onClick={() => shared("telegram")}>
          <PIc n="telegram-logo" s={16} />
          Telegram
        </a>
        <button
          type="button"
          className="pk-bt"
          data-on={copied ? "copied" : undefined}
          onClick={() => {
            void navigator.clipboard?.writeText(link).then(
              () => {
                setCopied(true);
                shared("copy");
              },
              () => undefined,
            );
          }}
        >
          <PIc n={copied ? "check" : "copy"} s={16} />
          {copied ? "Copied" : "Copy link"}
        </button>
      </span>
    </section>
  );
}

const LIVE_EVERY_MS = 30_000;

/**
 * Who is ahead during the contest, from the newest provisional readings: "@a is ahead by $1,234.00 so far (read 01:31).
 * Not final: the end reading decides." Nothing before the first provisional reading of every trader.
 */
export function leadSoFar(market: PredictMarketView, zone: string | undefined): string | null {
  if (market.rules.comparator === "return_gt_asset") return returnsSoFar(market, zone);
  const moves = market.subjects.map((subject) => {
    const mine = market.readings.filter((one) => one.subject === subject.key);
    const start = mine.find((one) => one.role === "start");
    const last = [...mine].reverse().find((one) => one.role === "interim");
    return start === undefined || last === undefined ? null : { subject, change: Number(last.value) - Number(start.value), readAt: last.readAt };
  });
  if (moves.some((one) => one === null) || moves.length === 0) return null;
  const known = moves as { subject: PredictSubject; change: number; readAt: string }[];
  const at = `${whenShort(known[0]!.readAt, zone).split(", ").pop() ?? ""} ${zoneOf(zone)}`;
  if (known.length === 1) {
    const one = known[0]!;
    return `${nameOf(one.subject)} is ${one.change > 0 ? "up" : one.change < 0 ? "down" : "flat"} so far (read ${at}). Not final: the end reading decides.`;
  }
  const [a, b] = known as [(typeof known)[0], (typeof known)[0]];
  if (a.change === b.change) return `Level so far (read ${at}): a tie goes to ${pickName(market, "no")}. Not final: the end reading decides.`;
  const [ahead, behind] = a.change > b.change ? [a, b] : [b, a];
  // The head-to-head rule (frozen): YES when the first trader's change is the greater; a tie pays NO.
  return `${nameOf(ahead.subject)} is ahead by ${usdText((ahead.change - behind.change).toFixed(2)) ?? ""} so far (read ${at}). Not final: the end reading decides.`;
}

/** Trader vs a coin, during the contest: each one's return so far, from the newest provisional readings. */
function returnsSoFar(market: PredictMarketView, zone: string | undefined): string | null {
  const moves = market.subjects.map((subject) => {
    const mine = market.readings.filter((one) => one.subject === subject.key);
    const start = mine.find((one) => one.role === "start");
    const last = [...mine].reverse().find((one) => one.role === "interim");
    const moved = start === undefined || last === undefined ? null : percent(returnBetween(start, last));
    return moved === null || last === undefined ? null : { subject, moved, readAt: last.readAt };
  });
  if (moves.length !== 2 || moves.some((one) => one === null)) return null;
  const [a, b] = moves as [NonNullable<(typeof moves)[0]>, NonNullable<(typeof moves)[0]>];
  const at = `${whenShort(a.readAt, zone).split(", ").pop() ?? ""} ${zoneOf(zone)}`;
  return `${nameOf(a.subject)} ${a.moved}, ${nameOf(b.subject)} ${b.moved} so far (read ${at}). Not final: the end reading decides.`;
}

/** A moment without its clock's name: the line names it once. */
const at = (iso: string, zone: string | undefined): string => when(iso, zone).replace(/ \S+$/, "");

/**
 * The market's moments in ONE line, as the card's footer says its time (never five dated columns of microtext):
 * when picks close, how long the race runs, when the result is read; settled, when it ran. The clock is named once.
 */
function Moments({ market, now }: { market: PredictMarketView; now: number }) {
  const zone = usePredictZone();
  const clock = zoneOf(zone, new Date(market.observesAt));
  const span = windowWords(market.rules.windowMinutes);
  const parts: string[] =
    Date.parse(market.opensAt) > now
      ? [`Picks open ${at(market.opensAt, zone)}`, `close ${at(market.closesAt, zone)}`]
      : Date.parse(market.closesAt) > now
        ? [`Picks close ${at(market.closesAt, zone)}`, `the race runs ${span}`, `result ${at(market.observesAt, zone)}`]
        : market.status === "resolved" || market.status === "void"
          ? [`Raced ${at(market.measureFrom, zone)} to ${at(market.observesAt, zone)}`]
          : [`Picks closed ${at(market.closesAt, zone)}`, `result ${at(market.observesAt, zone)}`];
  return (
    <p className="pd-blk pd-when" aria-label="When">
      {parts.join(" · ")} {clock}
    </p>
  );
}

/** The stored decision, in one sentence: who won, and when it was decided from the stored readings. */
/**
 * THE MARKET IN FIGURES, in the rail:
 * the booked picks, the wallets behind them and the test dollars in; on a settled market the test dollars paid out. Booked
 * trades only (stats.ts); nothing at all before the first pick, never a zero drawn as a figure.
 */
function Totals({ market, picks }: { market: PredictMarketView; picks: MarketPicks | null }) {
  if (picks === null || picks.picks === 0) return null;
  const figs: [string, string][] = [
    ["Picks", picks.picks.toLocaleString("en-US")],
    ["Pickers", picks.wallets.toLocaleString("en-US")],
    ["Test $ in", testDollars(picks.dollars)],
  ];
  if (market.status === "resolved" && picks.paid > 0) figs.push(["Test $ paid", testDollars(picks.paid)]);
  return (
    <section className="pd-blk pd-tot" aria-label="This market's picks">
      <div className="pd-pl-figs">
        {figs.map(([label, value]) => (
          <span key={label} className="pd-pl-fg">
            <span className="pk-lab">{label}</span>
            <b className="pk-disp">{value}</b>
          </span>
        ))}
      </div>
    </section>
  );
}

function Result({ market }: { market: PredictMarketView }) {
  const zone = usePredictZone();
  const result = market.result;
  if (result === null) return null;
  // The two final figures under the winner, the winner's first: "+$2.5k vs +$1.2k" (a result needs its numbers).
  const lost = result.side === "yes" ? "no" : "yes";
  const [w, l] = [settledNow(market, result.side), settledNow(market, lost)];
  return (
    <section className="pd-blk pd-res" data-side={result.side} data-pvp={pickSubject(market, "yes") === undefined ? undefined : ""} aria-label="Result">
      <p className="pd-won">
        <b>{outcomeWords(market, result.side)}</b>
        {w === null || l === null ? null : (
          <span className="pd-won-f">
            <span data-t={w.value > 0 ? "up" : w.value < 0 ? "dn" : undefined}>{w.text}</span> vs{" "}
            <span data-t={l.value > 0 ? "up" : l.value < 0 ? "dn" : undefined}>{l.text}</span>
          </span>
        )}
      </p>
      <p className="pd-fine">Decided {when(result.decidedAt, zone)} from the readings PNL stored.</p>
    </section>
  );
}

/** Each trader's start, end and change as decided: the figures the card's result came from. */
function Decided({ market }: { market: PredictMarketView }) {
  const result = market.result;
  if (result === null) return null;
  const vsCoin = market.rules.comparator === "return_gt_asset";
  return (
    <div className="pd-scroll">
      <table className="pd-tab pd-rt" aria-label="Result">
        <thead>
          <tr>
            <th scope="col">{vsCoin ? "Side" : "Trader"}</th>
            <th scope="col">Start</th>
            <th scope="col">End</th>
            <th scope="col">{vsCoin ? "Return" : "Change"}</th>
          </tr>
        </thead>
        <tbody>
          {result.values.map((row) => {
            const subject = subjectOf(market, row.subject);
            return (
              <tr key={row.subject}>
                <th scope="row">{subject === undefined ? row.subject : nameOf(subject)}</th>
                <td data-l="Start">{usdText(row.start)}</td>
                <td data-l="End">{usdText(row.end)}</td>
                {vsCoin ? (
                  <td data-t={Number(row.return) > 0 ? "up" : Number(row.return) < 0 ? "dn" : undefined}>{percent(row.return)}</td>
                ) : (
                  <td data-t={Number(row.change) > 0 ? "up" : Number(row.change) < 0 ? "dn" : undefined}>{usdText(row.change, true)}</td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

const ROLE: Record<PredictReading["role"], string> = { start: "Start", interim: "Interim", end: "End" };

/** Every stored reading: the evidence a result is decided from. */
function Readings({ market }: { market: PredictMarketView }) {
  const zone = usePredictZone();
  const vsCoin = market.rules.comparator === "return_gt_asset";
  if (market.readings.length === 0) return null;
  return (
    <div className="pd-scroll">
      <table className="pd-tab pd-rd" aria-label={`${market.readings.length} readings stored from Hyperliquid, times ${zoneOf(zone)}`}>
        <thead>
          <tr>
            <th scope="col">{vsCoin ? "Side" : "Trader"}</th>
            <th scope="col">Reading</th>
            <th scope="col">{vsCoin ? "Read" : "All-time perps PnL"}</th>
            <th scope="col">Hyperliquid time</th>
            <th scope="col">PNL read at</th>
            <th scope="col">Fingerprint</th>
          </tr>
        </thead>
        <tbody>
          {market.readings.map((reading) => {
            const subject = subjectOf(market, reading.subject);
            return (
              <tr key={reading.evidenceId} data-prov={reading.provisional || undefined}>
                <th scope="row">{subject === undefined ? reading.subject : nameOf(subject)}</th>
                <td>
                  {ROLE[reading.role]}
                  {reading.provisional ? <small> · provisional</small> : null}
                </td>
                <td>{reading.equity === undefined ? usdText(reading.value) : `${usdText(reading.value) ?? ""} PnL · ${usdText(reading.equity) ?? ""} account`}</td>
                <td data-l="Hyperliquid">{whenShort(reading.sourceAt, zone)}</td>
                <td data-l="PNL read at">{whenShort(reading.readAt, zone)}</td>
                <td data-l="Fingerprint">
                  <code title={`sha256 of the raw answer PNL stored: ${reading.sha256}`}>{reading.sha256.slice(0, 10)}</code>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * How the market settles, in full, frozen when it opened, and the readings it settles on: ONE fold, closed, for whoever
 * clicked to know more. Every time in it is in the page's one clock (never a UTC rule sentence beside a GMT+8
 * timeline).
 */
function HowItSettles({ market }: { market: PredictMarketView }) {
  const zone = usePredictZone();
  const late = Math.round(market.rules.lateReadingMinutes / 60);
  return (
    <details className="pd-blk pd-check" aria-label="How it settles">
      <summary className="pd-check-s">
        <h2 className="pd-blk-h">How it settles</h2>
      </summary>
      <div className="pd-how">
        <p className="pd-rule">{versusRule(market) ?? soloRule(market) ?? market.rules.sentence}</p>
        <ul className="pd-rl">
          {market.rules.comparator === "return_gt_asset" ? (
            <li>
              <b>Source.</b> {pickName(market, "yes")}&apos;s Hyperliquid account (all-time PnL and account value, spot and perps) and Hyperliquid&apos;s {pickName(market, "no")} oracle price, the weighted median of its spot price on the major exchanges, read by PNL at the start and the end in the same minute.
            </li>
          ) : (
            <li>
              <b>Source.</b> Hyperliquid&apos;s all-time perps PnL, read by PNL at the start and the end, both traders in the same minute. Open positions count at their current price.
            </li>
          )}
          <li>
            <b>A late reading</b> is retried for {late} hours. If no complete reading comes, the market is void: it is never settled and nothing is paid out.
          </li>
          <li>
            <b>Settling.</b> PNL settles on the stored readings, never before {when(market.resolvesAfter, zone)}.
          </li>
          <li>
            <b>Test funds.</b> Solana Devnet test dollars, with no value. The prediction engine is not audited and one party settles it, so PNL runs it on test funds only.
          </li>
        </ul>
        <Decided market={market} />
        <Readings market={market} />
      </div>
    </details>
  );
}
