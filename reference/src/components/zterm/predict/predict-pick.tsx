"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

import type { PredictMarketView, PredictSide } from "@/lib/predict/contract";

import { onDemand } from "../on-demand";
import { WinFrame } from "../win-frame";
import { cents, chance, pickName, sheetTitle } from "./predict-format";
import { useYesPrice } from "./predict-live";

/**
 * A SIDE OF A MARKET, AS A KEY ON ITS CARD: people trade from the card itself. The trader's name on a key in their side's
 * colour; on an open market the press opens the trade window over the terminal on that trader, where the ticket buys or
 * sells. The window's code is its own chunk, asked for on the intent to open (on-demand.ts), as the Player Pass key's is.
 */
const TRADE_WINDOW = onDemand("the predict window", () => import("./predict-ticket"));

/** The event a booked trade sends, so the cards behind the window read this browser's picks again. */
export const POSITIONS_EVENT = "pnl:predict-positions";

const keep = (e: { stopPropagation: () => void }) => e.stopPropagation();
/** The frame a key opens its window over: the terminal it stands in. */
const hostOf = (key: Element | null): Element => key?.closest(".term") ?? key?.closest(".zt") ?? document.body;

/** A name as a key or a tile draws it. The "@" of a handle is its own part: the first thing a small phone drops
 *  (zterm-ui-predict.css, max-width 340px), before the handle is ever cut. */
export function Handle({ name }: { name: string }) {
  return name.startsWith("@") ? (
    <>
      <span className="pd-at">@</span>
      {name.slice(1)}
    </>
  ) : (
    <>{name}</>
  );
}

/** The trade window over `host`, once its chunk is in, opened on `side`. A trade booked in it reads the page again on close. */
function Opened({ market, side, now, host, close }: { market: PredictMarketView; side: PredictSide; now: number; host: Element | null; close: () => void }) {
  const body = TRADE_WINDOW.useModule();
  const router = useRouter();
  const booked = useRef(false);
  /* While the window is open on a phone the shell's tab bar steps aside (zterm-ui-predict.css `pd-sheet`): otherwise it
     stands lit over the sheet, and on a 320 px phone it covers the sheet's foot. */
  const shown = host !== null && body !== null;
  useEffect(() => {
    if (!shown || host === null) return;
    host.classList.add("pd-sheet");
    return () => host.classList.remove("pd-sheet");
  }, [shown, host]);
  if (host === null || body === null) return null;
  const done = () => {
    close();
    if (booked.current) router.refresh();
  };
  return createPortal(
    <div className="shr-host" onClick={keep} onMouseDown={keep}>
      <WinFrame kind="setup" small title={sheetTitle(market)} url={`z://predict/${market.slug}`} onClose={done}>
        <body.PredictTicket
          market={market}
          now={now}
          start={side}
          onBooked={() => {
            booked.current = true;
            window.dispatchEvent(new Event(POSITIONS_EVENT));
          }}
          onClose={done}
        />
      </WinFrame>
    </div>,
    host,
  );
}

/** The tick on the key of this browser's own pick. */
function Tick() {
  return (
    <svg className="pd-pk-ok" viewBox="0 0 16 16" aria-hidden="true">
      <path d="M3.5 8.5l3 3 6-7" />
    </svg>
  );
}

/**
 * A side's key under its face on the card: the trader's name, like a team's key in a match ("NAVI" | "BB8"), on the
 * side's colour with a pressable lip. This browser's own pick is the solid key with a tick (the other one dims, by the
 * card's `data-picked`); pressing it opens the window where that pick can be added to or sold. Closed or settled, it is a
 * plain label: the winner's says "Won", the loser's is dimmed.
 */
export function PickKey({ market, side, now, open, won, mine }: { market: PredictMarketView; side: PredictSide; now: number; open: boolean; won: PredictSide | null; mine: boolean }) {
  const key = useRef<HTMLButtonElement>(null);
  const [host, setHost] = useState<Element | null>(null);
  const name = pickName(market, side);
  const yes = useYesPrice(market);
  const price = won === null && market.status !== "void" && yes !== null ? cents(side === "yes" ? yes : 1 - yes) : null;
  // The side's chance on its own key: the key says who and how likely.
  const odds = won === null && market.status !== "void" && yes !== null ? chance(side === "yes" ? yes : 1 - yes) : null;
  if (!open) {
    return (
      <span className="pd-pk" data-side={side} data-won={won === null ? undefined : won === side ? "won" : "lost"} data-mine={mine ? "" : undefined}>
        <b className="pd-pk-n">
          <Handle name={name} />
        </b>
        {won === side ? <span className="pd-pk-c">Won</span> : mine ? <Tick /> : null}
      </span>
    );
  }
  return (
    <>
      <button
        ref={key}
        type="button"
        className="pd-pk"
        data-side={side}
        data-mine={mine ? "" : undefined}
        aria-haspopup="dialog"
        aria-label={mine ? `Your pick: ${name}. Add to it or sell` : `Buy ${name}${price === null ? "" : `, ${price}`}`}
        onPointerEnter={TRADE_WINDOW.warm}
        onFocus={TRADE_WINDOW.warm}
        onClick={(e) => {
          e.stopPropagation();
          TRADE_WINDOW.open(() => setHost(hostOf(key.current)));
        }}
      >
        <b className="pd-pk-n">
          <Handle name={name} />
        </b>
        {mine ? <Tick /> : null}
        {odds === null ? null : (
          <span className="pd-pk-p" title={`The chance the picks give ${name}`}>
            {odds}
          </span>
        )}
      </button>
      <Opened market={market} side={side} now={now} host={host} close={() => setHost(null)} />
    </>
  );
}
