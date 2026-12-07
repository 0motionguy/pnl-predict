"use client";

import type { PredictMarketView, PredictSide, PredictSubject } from "@/lib/predict/contract";
import { liquidationGap, markOf, type CoinForm, type FormBySubject, type TraderFill, type TraderForm, type TraderPosition } from "@/lib/predict/form-view";
import type { PerpMarketCandles } from "@/lib/perps/market-candles";

import { Face } from "../face";
import { fieldStand } from "./predict-group";
import { pickSubject, percent, raceNow, raceOf, seedOf, settledNow, type Stand, usdShort } from "./predict-format";

/**
 * THE PLAYERS, on one market's page (a trader against BTC shows a BTC chart). One panel per side, in its side's
 * colour: a trader's PnL by window as PNL's perps board ranks it, the open book now and the newest trades; a coin's price,
 * its day and its five-minute candles. Stored figures only (form.ts, the perps terminal's candle feed); a side with nothing
 * stored draws no panel, and a part with nothing stored draws nothing.
 */
export function Players({ market, form, candles }: { market: PredictMarketView; form: FormBySubject; candles: PerpMarketCandles | null }) {
  const sides: readonly PredictSide[] = ["yes", "no"];
  // The figure the race is decided on leads each panel, the same one the card above draws ("+$1.8k in race" on the card
  // beside "24h PnL +$1.2k" in the panel would read as a contradiction; one source per figure).
  const race = raceOf(market);
  const settled = market.status === "resolved";
  const standOf = (side: PredictSide): (Stand & { label: string }) | null => {
    const stand = settled ? settledNow(market, side) : raceNow(race, side);
    return stand === null ? null : { ...stand, label: settled ? "Final" : "This race" };
  };
  const panels = sides.flatMap((side) => {
    const subject = pickSubject(market, side);
    const one = subject === undefined ? undefined : form[subject.key];
    if (subject === undefined || one === undefined) return [];
    return [
      one.kind === "trader" ? (
        <TraderPanel key={side} side={side} subject={subject} form={one} byReturn={market.rules.unit === "return"} race={standOf(side)} />
      ) : (
        <CoinPanel key={side} side={side} subject={subject} form={one} candles={candles} race={standOf(side)} />
      ),
    ];
  });
  // A field: every trader in it, one row each, the option's own pick marked.
  if (market.template === "field") return <Field market={market} form={form} />;
  // A one-subject market: its trader (in profit?, liquidated?) or its coin (will BTC hit?), in the first colour.
  if (panels.length === 0 && market.subjects.length === 1) {
    const subject = market.subjects[0]!;
    const one = form[subject.key];
    // A liquidation market's trader leads with the position it watches: where it is liquidated and how far the price is.
    const watch = market.template === "liquidation" ? { coin: market.rules.coin ?? "", side: market.rules.side ?? null } : null;
    if (one?.kind === "trader") panels.push(<TraderPanel key="solo" side="yes" subject={subject} form={one} byReturn={market.rules.unit === "return"} watch={watch} candles={watch === null ? null : candles} />);
    const level = market.template === "price_touch" ? Number(market.rules.level) : NaN;
    if (one?.kind === "coin") panels.push(<CoinPanel key="solo" side="yes" subject={subject} form={one} candles={candles} level={Number.isFinite(level) && level > 0 ? level : null} />);
  }
  if (panels.length === 0) return null;
  return (
    <section className="pd-pl" aria-label="The players" data-n={panels.length}>
      {panels}
    </section>
  );
}

const sign = (n: number | null | undefined) => (n == null || n === 0 ? undefined : n > 0 ? "up" : "dn");
const name = (subject: PredictSubject) => (subject.handle === null ? subject.name : `@${subject.handle}`);

/**
 * THE FIELD on one option's page (who will lead the board, of up to five traders): every trader of it, the race so far once it runs (or the final), their last day and week, their open PnL, the option's own
 * pick marked. Ordered by the race, else by the last day. Stored figures only.
 */
function Field({ market, form }: { market: PredictMarketView; form: FormBySubject }) {
  const rows = market.subjects.map((subject) => {
    const one = form[subject.key];
    const trader = one?.kind === "trader" ? one : null;
    return { subject, race: fieldStand(market, subject.key), day: trader?.pnl["24h"] ?? null, week: trader?.pnl["7d"] ?? null, open: trader?.unrealizedPnl ?? null };
  });
  const racing = rows.some((row) => row.race !== null);
  rows.sort((a, b) => ((racing ? b.race : b.day) ?? -Infinity) - ((racing ? a.race : a.day) ?? -Infinity));
  const usd = (n: number | null) => (n === null ? "–" : (usdShort(n) ?? "–"));
  return (
    <section className="pd-pl pd-fld" aria-label="The field">
      <table className="pd-pl-t">
        <thead>
          <tr>
            <th scope="col">The field</th>
            {racing ? <th scope="col">{market.status === "resolved" ? "Final" : "This race"}</th> : null}
            <th scope="col">24h PnL</th>
            <th scope="col">7d PnL</th>
            <th scope="col">Open PnL</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, i) => (
            <tr key={row.subject.key} data-pick={row.subject.key === market.rules.pick ? "" : undefined}>
              <th scope="row">
                <span className="pd-fld-r">{i + 1}</span>
                <Face h={seedOf(row.subject)} src={row.subject.face} s={28} />
                <b>{name(row.subject)}</b>
              </th>
              {racing ? <td data-sign={sign(row.race)}>{usd(row.race)}</td> : null}
              <td data-sign={sign(row.day)}>{usd(row.day)}</td>
              <td data-sign={sign(row.week)}>{usd(row.week)}</td>
              <td data-sign={sign(row.open)}>{usd(row.open)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </section>
  );
}

function Fig({ label, value, text }: { label: string; value: number | null; text: string | null }) {
  return (
    <span className="pd-pl-fg">
      <span className="pk-lab">{label}</span>
      <b className="pk-disp" data-sign={sign(value)}>
        {text ?? "–"}
      </b>
    </span>
  );
}

// `byReturn`: the market is measured on the account's return (a trader against a coin), so that figure leads the panel.
function TraderPanel({
  side,
  subject,
  form,
  byReturn,
  race = null,
  watch = null,
  candles = null,
}: {
  side: PredictSide;
  subject: PredictSubject;
  form: TraderForm;
  byReturn: boolean;
  race?: (Stand & { label: string }) | null;
  /** On a liquidation market: the position it watches. */
  watch?: { coin: string; side: string | null } | null;
  candles?: PerpMarketCandles | null;
}) {
  const usd = (n: number | null) => (n === null ? null : usdShort(n));
  const watched = watch === null ? undefined : form.positions.find((p) => p.coin.replace(/^[a-z]+:/, "") === watch.coin && (watch.side === null || p.side === watch.side));
  return (
    <article className="pd-pl-p" data-side={side} aria-label={name(subject)}>
      <header className="pd-pl-h">
        <Face h={seedOf(subject)} src={subject.face} s={40} />
        <span className="pd-pl-n">
          <b>{name(subject)}</b>
          <span>{form.rank === null ? "Hyperliquid perps" : `#${form.rank} on PNL's perps board`}</span>
        </span>
        {subject.page === null ? null : (
          <a className="pk-bt pk-sm" href={subject.page}>
            Profile
          </a>
        )}
      </header>
      <div className="pd-pl-figs">
        {race === null ? null : <Fig label={race.label} value={race.value} text={race.text} />}
        {/* One figure for the race per side (never "this race −4.49%" beside "24h return +15.81%"): once it runs, the
            race's own figure stands for the return; the PnL windows under it are the trader's record. */}
        {byReturn && race === null && form.return24h !== null ? <Fig label="24h return" value={form.return24h} text={form.return24h === null ? null : percent(form.return24h)} /> : null}
        <Fig label="24h PnL" value={form.pnl["24h"]} text={usd(form.pnl["24h"])} />
        <Fig label="7d PnL" value={form.pnl["7d"]} text={usd(form.pnl["7d"])} />
        <Fig label="30d PnL" value={form.pnl["30d"]} text={usd(form.pnl["30d"])} />
        <Fig label="Open PnL" value={form.unrealizedPnl} text={usd(form.unrealizedPnl)} />
      </div>
      {watch === null ? null : <Liquidation position={watched} coin={watch.coin} candles={candles} />}
      {form.positions.length === 0 ? (
        <p className="pd-pl-none">No open position right now.</p>
      ) : (
        <table className="pd-pl-t" aria-label="Open positions">
          <thead>
            <tr>
              <th scope="col">Open now</th>
              <th scope="col">Size</th>
              <th scope="col">PnL</th>
            </tr>
          </thead>
          <tbody>
            {form.positions.map((p) => (
              <tr key={`${p.coin}-${p.side}`}>
                <th scope="row">
                  <b data-side={p.side}>{p.side === "long" ? "Long" : "Short"}</b> {p.coin.replace(/^[a-z]+:/, "")}
                  {p.leverage === null ? null : <small> {Math.round(p.leverage)}x</small>}
                </th>
                <td>{p.valueUsd === null ? "–" : (usdShort(Math.abs(p.valueUsd)) ?? "–").replace(/^[+−]/, "")}</td>
                <td data-sign={sign(p.unrealizedPnl)}>{p.unrealizedPnl === null ? "–" : usdShort(p.unrealizedPnl)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {form.fills.length === 0 ? null : (
        <table className="pd-pl-t" aria-label="Latest trades">
          <thead>
            <tr>
              <th scope="col">Latest trades</th>
              <th scope="col">Price</th>
              <th scope="col">Closed PnL</th>
            </tr>
          </thead>
          <tbody>
            {mergeFills(form.fills).slice(0, 5).map((f, i) => (
              <tr key={`${f.at}-${i}`}>
                <th scope="row">
                  <b data-side={f.side === "buy" ? "long" : "short"}>{f.side === "buy" ? "Buy" : "Sell"}</b> {f.coin.replace(/^[a-z]+:/, "")}
                  <small> {clock(f.at)}</small>
                </th>
                <td>{priceText(f.px)}</td>
                <td data-sign={sign(f.closedPnl)}>{f.closedPnl === 0 ? "–" : usdShort(f.closedPnl)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </article>
  );
}

function CoinPanel({
  side,
  subject,
  form,
  candles,
  race = null,
  level = null,
}: {
  side: PredictSide;
  subject: PredictSubject;
  form: CoinForm;
  candles: PerpMarketCandles | null;
  race?: (Stand & { label: string }) | null;
  /** A price market's target, ruled across the candles. */
  level?: number | null;
}) {
  return (
    <article className="pd-pl-p" data-side={side} aria-label={subject.name}>
      <header className="pd-pl-h">
        <Face h={seedOf(subject)} src={subject.face} s={40} />
        <span className="pd-pl-n">
          <b>{subject.name}</b>
          <span>Hyperliquid perpetual</span>
        </span>
      </header>
      <div className="pd-pl-figs">
        {race === null ? null : <Fig label={race.label} value={race.value} text={race.text} />}
        <Fig label="Price" value={null} text={`$${priceText(form.price)}`} />
        {race === null ? <Fig label="24h" value={form.change24h} text={percent(form.change24h)} /> : null}
        {level === null ? null : <Fig label="Target" value={null} text={`$${priceText(level)}`} />}
      </div>
      <Candles candles={candles} fallback={form.series} level={level} />
    </article>
  );
}

/**
 * Fills split by the venue into many pieces at one price and minute read as one trade (never five identical "Buy ETH
 * 03:50" rows): the pieces of one coin, side, price and minute are summed. Newest first, as given. Pure.
 */
export function mergeFills(fills: readonly TraderFill[]): TraderFill[] {
  const out: TraderFill[] = [];
  for (const f of fills) {
    const last = out.at(-1);
    if (last !== undefined && last.coin === f.coin && last.side === f.side && last.px === f.px && last.at.slice(0, 16) === f.at.slice(0, 16)) {
      out[out.length - 1] = { ...last, sz: last.sz + f.sz, closedPnl: last.closedPnl + f.closedPnl };
      continue;
    }
    out.push({ ...f });
  }
  return out;
}

/**
 * THE POSITION A LIQUIDATION MARKET WATCHES: the price
 * now, where it is liquidated and how far that is, on one rule from entry to liquidation; the coin's candles with the
 * liquidation level ruled across when the stored feed has the coin. A position no longer open says so.
 */
function Liquidation({ position, coin, candles }: { position: TraderPosition | undefined; coin: string; candles: PerpMarketCandles | null }) {
  if (position === undefined) return <p className="pd-pl-none">The {coin} position is closed: it can no longer be liquidated.</p>;
  const mark = markOf(position);
  const liq = position.liquidationPx ?? null;
  const gap = liquidationGap(position);
  const entry = position.entryPx;
  const points = [entry, mark, liq].filter((n): n is number => n !== null && Number.isFinite(n) && n > 0);
  const lo = Math.min(...points);
  const hi = Math.max(...points);
  const at = (n: number) => (hi === lo ? 50 : ((n - lo) / (hi - lo)) * 100);
  return (
    <div className="pd-liq" data-side={position.side}>
      <div className="pd-pl-figs">
        <Fig label={`${coin} now`} value={null} text={mark === null ? null : `$${priceText(mark)}`} />
        <Fig label="Liquidated at" value={null} text={liq === null ? null : `$${priceText(liq)}`} />
        <Fig label={position.side === "short" ? "Rise to it" : "Fall to it"} value={null} text={gap === null ? null : percent(gap)} />
      </div>
      {mark === null || liq === null ? null : (
        <div className="pd-liq-r" aria-hidden="true">
          <i className="pd-liq-t" />
          {entry === null ? null : (
            <span className="pd-liq-m" data-k="entry" style={{ left: `${at(entry)}%` }}>
              Entry ${priceText(entry)}
            </span>
          )}
          <span className="pd-liq-m" data-k="now" style={{ left: `${at(mark)}%` }}>
            Now
          </span>
          <span className="pd-liq-m" data-k="liq" style={{ left: `${at(liq)}%` }}>
            Liquidation
          </span>
        </div>
      )}
      {candles === null ? null : <Candles candles={candles} fallback={[]} level={liq} />}
    </div>
  );
}

/** A price as the venue would print it: whole dollars over a thousand, cents under it. */
/**
 * The prices named at a chart's edge: the top and the bottom of its range, the last price and a ruled level, each only
 * when it stands clear of the ones before it (a fifteenth of the range), so no two labels sit on one another. Pure.
 */
export function axisMarks(hi: number, lo: number, last: number, level: number | null): { k: string; v: number }[] {
  const span = hi - lo;
  const out: { k: string; v: number }[] = [];
  const room = (v: number) => out.every((m) => span <= 0 || Math.abs(m.v - v) / span >= 1 / 15);
  for (const [k, v] of [["lvl", level], ["now", last], ["hi", hi], ["lo", lo]] as const) {
    if (v !== null && Number.isFinite(v) && room(v)) out.push({ k, v });
  }
  return out;
}

function priceText(px: number): string {
  return px >= 1000 ? Math.round(px).toLocaleString("en-US") : px >= 1 ? px.toFixed(2) : px.toPrecision(4);
}

function clock(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? "" : d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

/**
 * The coin's five-minute candles from the perps terminal's stored feed (the last eight hours), up green and down red, its
 * last price ruled across. Without candles, the Predict worker's own five-minute prices as a line.
 */
function Candles({ candles, fallback, level = null }: { candles: PerpMarketCandles | null; fallback: [number, number][]; level?: number | null }) {
  const bars = [...(candles?.bars ?? []), ...(candles?.current ? [candles.current] : [])]
    .map((b) => ({ o: Number(b.open), h: Number(b.high), l: Number(b.low), c: Number(b.close), t: Date.parse(b.start_at) }))
    .filter((b) => [b.o, b.h, b.l, b.c].every((v) => Number.isFinite(v) && v > 0));
  const W = 600;
  const H = 180;
  const PAD = 8;
  if (bars.length >= 6) {
    // A level to rule across (a liquidation price) widens the scale to take it in.
    const lo = Math.min(...bars.map((b) => b.l), ...(level === null ? [] : [level]));
    const hi = Math.max(...bars.map((b) => b.h), ...(level === null ? [] : [level]));
    const y = (v: number) => (hi === lo ? H / 2 : PAD + (1 - (v - lo) / (hi - lo)) * (H - 2 * PAD));
    const step = W / bars.length;
    const body = Math.max(1, step * 0.62);
    const last = bars.at(-1)!;
    const first = bars[0]!;
    return (
      <figure className="pd-pl-c">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label={`Five-minute candles, last ${Math.round((last.t - first.t) / 3_600_000)} hours`}>
          <line className="pd-pl-last" x1="0" x2={W} y1={y(last.c)} y2={y(last.c)} />
          {level === null ? null : <line className="pd-pl-lvl" x1="0" x2={W} y1={y(level)} y2={y(level)} />}
          {bars.map((b, i) => {
            const x = i * step + step / 2;
            const up = b.c >= b.o;
            return (
              <g key={b.t} data-up={up ? "" : undefined}>
                <line x1={x} x2={x} y1={y(b.h)} y2={y(b.l)} />
                <rect x={x - body / 2} width={body} y={Math.min(y(b.o), y(b.c))} height={Math.max(1, Math.abs(y(b.o) - y(b.c)))} />
              </g>
            );
          })}
        </svg>
        {/* The scale, named at the right edge: the top and the bottom of the range, the last price, the ruled level. */}
        <span className="pd-pl-ax" aria-hidden="true">
          {axisMarks(hi, lo, last.c, level).map((m) => (
            <b key={m.k} data-k={m.k} style={{ top: `${(y(m.v) / H) * 100}%` }}>
              {m.k === "lvl" ? "Target " : ""}${priceText(m.v)}
            </b>
          ))}
        </span>
        <figcaption>
          <span>{clock(new Date(first.t).toISOString())}</span>
          <span>5-minute candles · Hyperliquid</span>
          <span>{clock(new Date(last.t).toISOString())}</span>
        </figcaption>
      </figure>
    );
  }
  if (fallback.length < 2) return null;
  const lo = Math.min(...fallback.map(([, v]) => v));
  const hi = Math.max(...fallback.map(([, v]) => v));
  const t0 = fallback[0]![0];
  const t1 = fallback.at(-1)![0];
  const x = (t: number) => (t1 === t0 ? W : ((t - t0) / (t1 - t0)) * W);
  const y = (v: number) => (hi === lo ? H / 2 : PAD + (1 - (v - lo) / (hi - lo)) * (H - 2 * PAD));
  return (
    <figure className="pd-pl-c">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" role="img" aria-label="Price over the last day">
        <polyline points={fallback.map(([t, v]) => `${x(t).toFixed(1)},${y(v).toFixed(1)}`).join(" ")} />
      </svg>
      <figcaption>
        <span>{clock(new Date(t0).toISOString())}</span>
        <span>Price · Hyperliquid</span>
        <span>{clock(new Date(t1).toISOString())}</span>
      </figcaption>
    </figure>
  );
}
