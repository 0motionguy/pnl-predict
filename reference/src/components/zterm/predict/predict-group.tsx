"use client";

import NextLink from "next/link";

import type { PredictMarketView } from "@/lib/predict/contract";
import type { FormBySubject } from "@/lib/predict/form-view";
import type { MarketPicks } from "@/lib/predict/stats";
import { zPath } from "@/lib/v2/z-path";

import { Face } from "../face";
import { chance, nameOf, phaseOf, seedOf, testDollars, timeLine, usdShort, windowShort } from "./predict-format";
import { useYesPrice } from "./predict-live";
import { PickKey } from "./predict-pick";

/**
 * A FIELD, AS ONE CARD: who will lead the board, of up to five traders. The engine trades two outcomes only, so each trader of a field is its own Yes/No market
 * ("will @a earn the most of these five?") sharing `group.key`; the hub folds them back into one card, as a
 * multi-outcome event: one row per trader with their face, their figure, the chance the picks give them and a key
 * that backs them. A row's name opens that option's page. At most one option ever pays (one shared reading).
 */
export type MarketGroup = { key: string; title: string; options: PredictMarketView[] };
export type HubItem = { kind: "one"; market: PredictMarketView } | { kind: "group"; group: MarketGroup };

/** The hub's list with every field folded into one item, the fields first (a field is a whole row of the hub: one standing
 *  between two cards left a card alone on its row), the rest in their order. Pure. */
export function foldGroups(markets: readonly PredictMarketView[]): HubItem[] {
  const out: HubItem[] = [];
  const seen = new Map<string, MarketGroup>();
  for (const market of markets) {
    const group = market.template === "field" ? market.group : null;
    if (group === null || group === undefined) {
      out.push({ kind: "one", market });
      continue;
    }
    const held = seen.get(group.key);
    if (held !== undefined) {
      held.options.push(market);
      continue;
    }
    const fresh: MarketGroup = { key: group.key, title: group.title, options: [market] };
    seen.set(group.key, fresh);
    out.push({ kind: "group", group: fresh });
  }
  return [...out.filter((item) => item.kind === "group"), ...out.filter((item) => item.kind === "one")];
}

/** The option's trader: the subject its frozen `rules.pick` names. */
export const pickOf = (market: PredictMarketView) => market.subjects.find((one) => one.key === market.rules.pick);

/**
 * Where a trader of a field stands: their PnL change since the start reading (the newest reading), or as decided once
 * settled. Null before the race has two readings of them. Pure.
 */
export function fieldStand(market: PredictMarketView, key: string): number | null {
  const decided = market.status === "resolved" ? market.result?.values.find((one) => one.subject === key) : undefined;
  if (decided !== undefined) {
    const value = Number(decided.change);
    return Number.isFinite(value) ? value : null;
  }
  const own = market.readings.filter((one) => one.subject === key).sort((a, b) => Date.parse(a.readAt) - Date.parse(b.readAt));
  const start = own.find((one) => one.role === "start");
  const last = own.at(-1);
  if (start === undefined || last === undefined || last === start) return null;
  const value = Number(last.value) - Number(start.value);
  return Number.isFinite(value) ? value : null;
}

function Option({ market, now, form, racing, winner, here }: { market: PredictMarketView; now: number; form?: FormBySubject; racing: boolean; winner: boolean; here: boolean }) {
  const subject = pickOf(market);
  const yes = useYesPrice(market);
  if (subject === undefined) return null;
  const open = (market.status === "open" || market.status === "draft") && Date.parse(market.opensAt) <= now && Date.parse(market.closesAt) > now;
  const won = market.status === "resolved" ? (market.result?.side ?? null) : null;
  const stand = fieldStand(market, subject.key);
  const one = form?.[subject.key];
  const day = one?.kind === "trader" ? one.pnl["24h"] : null;
  // What the figure under the name is: the race so far (or the final), else the trader's last day.
  const [figure, label] = racing || won !== null ? [stand, won !== null ? "final" : "in race"] : [day, "24h PnL"];
  const text = figure === null ? null : usdShort(figure);
  return (
    <li className="pd-grp-o" data-won={winner ? "" : undefined} data-here={here ? "" : undefined} aria-current={here ? "page" : undefined}>
      <Face h={seedOf(subject)} src={subject.face} s={40} />
      <NextLink prefetch={false} href={zPath(`/v2/predict/${encodeURIComponent(market.slug)}`)} className="pd-grp-n" aria-label={`Details: ${nameOf(subject)}`}>
        <b>{nameOf(subject)}</b>
        {text === null ? null : (
          <span>
            <span data-sign={figure! > 0 ? "up" : figure! < 0 ? "dn" : undefined}>{text}</span> {label}
          </span>
        )}
      </NextLink>
      <b className="pd-grp-p pk-disp">{winner ? "Won" : won !== null || yes === null || market.status === "void" ? "–" : chance(yes)}</b>
      <span className="pd-grp-k">
        <PickKey market={market} side="yes" now={now} open={open} won={won} mine={false} />
      </span>
    </li>
  );
}

/**
 * `here`: on an option's own page, that option's market id. The card then heads the page: its title is the page's one
 * heading, and the option the page is about is marked (the page asks the same question as the hub's card).
 */
export function GroupCard({ group, now, form, picks, here = null }: { group: MarketGroup; now: number; form?: FormBySubject; picks?: Record<string, MarketPicks>; here?: string | null }) {
  const lead = group.options[0]!;
  const phase = phaseOf(lead, now);
  const time = timeLine(lead, now);
  const racing = lead.status === "observing" || lead.status === "awaiting_verification" || lead.status === "closed";
  const winner = group.options.find((one) => one.status === "resolved" && one.result?.side === "yes")?.id ?? null;
  // The likeliest first while picks are open; in the race, who earns most so far; settled, the winner first.
  const order = [...group.options].sort((a, b) => {
    if (winner !== null) return (b.id === winner ? 1 : 0) - (a.id === winner ? 1 : 0);
    if (racing) return (fieldStand(b, b.rules.pick ?? "") ?? -Infinity) - (fieldStand(a, a.rules.pick ?? "") ?? -Infinity);
    return (b.price?.yes ?? 0) - (a.price?.yes ?? 0);
  });
  const total = group.options.reduce((sum, one) => sum + (picks?.[one.id]?.picks ?? 0), 0);
  const dollars = group.options.reduce((sum, one) => sum + (picks?.[one.id]?.dollars ?? 0), 0);
  const board = lead.rules.board ?? null;
  return (
    <article className="pd-card pd-grp" data-tone={phase.tone} aria-label={group.title}>
      {here === null ? (
        <header className="pd-card-h">
          <b className="pd-card-t">{group.title}</b>
        </header>
      ) : (
        <h1 className="pd-card-h">
          <b className="pd-card-t">{group.title}</b>
        </h1>
      )}
      {/* What the field is and how it is won, in one line. */}
      <p className="pd-grp-b">
        {board === null ? `${group.options.length} traders` : board} · most PnL in {windowShort(lead.rules.windowMinutes)} wins
      </p>
      <ol className="pd-grp-l">
        {order.map((option) => (
          <Option key={option.id} market={option} now={now} form={form} racing={racing} winner={option.id === winner} here={option.id === here} />
        ))}
      </ol>
      {time === null && total === 0 ? null : (
        <footer className="pd-card-f">
          {time === null ? <span /> : (
            <span className="pd-ph" data-urgency={time.urgency}>
              {time.text}
            </span>
          )}
          {total === 0 ? null : (
            <span className="pd-vol" title="Booked picks across this field, in Devnet test dollars">
              {total.toLocaleString("en-US")} {total === 1 ? "pick" : "picks"} · {testDollars(dollars)}
            </span>
          )}
        </footer>
      )}
    </article>
  );
}
