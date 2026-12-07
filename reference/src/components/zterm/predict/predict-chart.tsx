"use client";

import { useId, useState } from "react";

import { chance, whenShort, zoneOf } from "./predict-format";
import { usePredictZone } from "./predict-now";

/** One stored price read: the Yes price (0..1) at a moment. */
export interface PricePoint {
  at: string;
  yes: number;
}

const RANGES = [
  ["6h", "6H", 6 * 3_600_000],
  ["1d", "1D", 24 * 3_600_000],
  ["all", "All", Number.POSITIVE_INFINITY],
] as const;
type Range = (typeof RANGES)[number][0];

const W = 720;
const H = 200;

// Oldest first whatever order they came in (an opening price listed after later reads would put the line's start left
// of the card).
const readable = (history: readonly PricePoint[]): PricePoint[] =>
  history.filter((one) => Number.isFinite(Date.parse(one.at)) && one.yes >= 0 && one.yes <= 1).sort((a, b) => Date.parse(a.at) - Date.parse(b.at));

/** PURE: whether a history draws a line: two readable stored prices at least, and a move of half a point or more (a flat
 *  line says nothing). The market's page asks it before it stands a box for the chart (never an empty box). */
export function chartDraws(history: readonly PricePoint[]): boolean {
  const points = readable(history);
  if (points.length < 2) return false;
  const ys = points.map((one) => one.yes);
  return Math.max(...ys) - Math.min(...ys) >= 0.005;
}

/**
 * THE YES PRICE OVER TIME, from the prices PNL stored while the market took picks (`PredictPrice`, one a minute; the
 * worker's own read of the engine's reserves). A line in Yes's colour on 0 to 100 %, the last stored price a dot. Fewer
 * than two stored prices draw nothing: a line needs two reads, and none is invented between them.
 */
export function PriceChart({ history, name = "Yes" }: { history: readonly PricePoint[]; name?: string }) {
  const zone = usePredictZone();
  const [range, setRange] = useState<Range>("all");
  const fade = `pd-fade-${useId().replace(/[^a-zA-Z0-9]/g, "")}`;
  if (!chartDraws(history)) return null;
  const points = readable(history);
  const last = Date.parse(points[points.length - 1]!.at);
  const length = last - Date.parse(points[0]!.at);
  const offered = RANGES.filter(([, , ms]) => ms < length);
  const span = RANGES.find(([key]) => key === range)![2];
  const shown = points.filter((one) => Date.parse(one.at) >= last - span);
  const drawn = shown.length >= 2 ? shown : points.slice(-2);
  const t0 = Date.parse(drawn[0]!.at);
  const t1 = Date.parse(drawn[drawn.length - 1]!.at);
  const x = (at: string) => (t1 === t0 ? W : ((Date.parse(at) - t0) / (t1 - t0)) * W);
  const y = (p: number) => H - p * H;
  const line = drawn.map((one, i) => `${i === 0 ? "M" : "L"}${x(one.at).toFixed(1)},${y(one.yes).toFixed(1)}`).join("");
  const area = `${line}L${W},${H}L0,${H}Z`;
  const end = drawn[drawn.length - 1]!;
  const first = drawn[0]!;
  const move = end.yes - first.yes;
  const cents = Math.round(move * 100);
  return (
    <figure className="pd-chart" aria-label={`${name} price from ${chance(first.yes)} to ${chance(end.yes)}`}>
      <figcaption className="pd-chart-h">
        <span className="pd-chart-n">{name}</span>
        <b className="pd-chart-now">{chance(end.yes)}</b>
        {cents === 0 ? null : (
          <span className="pd-chart-mv" data-t={cents > 0 ? "up" : "dn"}>
            {cents > 0 ? "+" : "−"}
            {Math.abs(cents)}¢
          </span>
        )}
        {offered.length === 0 ? null : (
        <span className="pk-seg pd-seg pd-chart-r" role="group" aria-label="Range">
          {[...offered, RANGES[RANGES.length - 1]!].map(([key, word]) => (
            <button key={key} type="button" className={key === range ? "on" : undefined} aria-pressed={key === range} onClick={() => setRange(key)}>
              {word}
            </button>
          ))}
        </span>
        )}
      </figcaption>
      <div className="pd-chart-b">
        <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
          {[0.25, 0.5, 0.75].map((p) => (
            <line key={p} x1="0" x2={W} y1={y(p)} y2={y(p)} className="pd-chart-g" data-mid={p === 0.5 || undefined} />
          ))}
          {/* The area under the line fades from Yes's colour to nothing, so the line stays the thing read. */}
          <defs>
            <linearGradient id={fade} x1="0" x2="0" y1="0" y2="1">
              <stop offset="0" className="pd-chart-a" stopOpacity="0.22" />
              <stop offset="1" className="pd-chart-a" stopOpacity="0" />
            </linearGradient>
          </defs>
          <path d={area} fill={`url(#${fade})`} />
          <path d={line} className="pd-chart-l" />
        </svg>
        <i className="pd-chart-dot" style={{ left: `${(x(end.at) / W) * 100}%`, top: `${(y(end.yes) / H) * 100}%` }} />
        <span className="pd-chart-y" aria-hidden="true">
          <b>100%</b>
          <b>75%</b>
          <b>50%</b>
          <b>25%</b>
          <b>0%</b>
        </span>
      </div>
      <span className="pd-chart-x" aria-hidden="true">
        <time dateTime={first.at}>{whenShort(first.at, zone).replace(/:\d\d$/, "")}</time>
        <time dateTime={end.at}>{`${whenShort(end.at, zone).replace(/:\d\d$/, "")} ${zoneOf(zone)}`}</time>
      </span>
    </figure>
  );
}
