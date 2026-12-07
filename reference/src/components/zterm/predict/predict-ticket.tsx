"use client";

import { useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { WalletSessionContext } from "@/components/network/WalletSessionContext";
import { track } from "@/lib/observability/posthog/track";
import { MIN_SELL_SHARES_MICRO, PREDICT_ERRORS, type PredictMarketView, type PredictPosition, type PredictQuote, type PredictSellQuote, type PredictSide, type WalletKind } from "@/lib/predict/contract";

import { Face } from "../face";
import { useViewerWallet } from "../pack";
import { cents, dollars, pickName, pickSubject, seedOf, span, tokens } from "./predict-format";
import { sawPrice, useYesPrice } from "./predict-live";
import { Handle } from "./predict-pick";
import { sampleQuote } from "./predict-sample";
import {
  claimWinnings, demoWallet, followPick, isPredictCode, microText, ownAddressOf, ownWallet, pendingFor, placePick, placeSell, preferredSigner, preferSigner, refusalWords, signerOf, type KeptWhich, signerKind, subscribeSigner,
  walletPositions, type PickOutcome, type TradeWallet,
} from "./predict-trade";

import "@/styles/zterm-ui-predict.css";

/**
 * THE PREDICT TICKET, the window a card's trader key opens and the panel beside a market's page: trade from the card,
 * straightforward, no small print. The two traders to pick from with their price, Buy or Sell, the amount, ONE line of quote, one
 * key. Everything else a market says (its rules, readings, result) is on its page, for whoever wants to know more.
 *
 * The quote is the server's (`POST /api/v2/predict/quote`), asked again when the pick changes and every 15 s. The press runs
 * the money path (`predict-trade.ts`): build (test funds first when the wallet needs them), sign with the chosen wallet (a
 * signed-in visitor's own Solana wallet by default, this browser's demo wallet otherwise or on the switch: `useSigner`),
 * send, then the status until the chain's finalized answer. The signed trade is kept before it is sent: a lost
 * answer or a reload sends the SAME signed bytes again or asks for the signature, never a second trade, and the key stays
 * shut while a kept trade is unanswered.
 */
type Step = "quote" | "prepare" | "sign" | "sent" | "done";
type Mode = "buy" | "sell";
/** Test dollars a buy can take. A 24-hour market's seed is 200 and one pick is at most a quarter of it (0); a round's
 *  is 50 (2.50). The keys are round figures; any amount up to the most can be typed. */
const AMOUNTS_DAY = [5, 10, 25, 50] as const;
const AMOUNTS_ROUND = [1, 2, 5, 10] as const;
const MOST_DAY = 50;
const MOST_ROUND = 12;
/** The part of what the wallet holds a sell takes. */
const PARTS = [
  [0.25, "25%"],
  [0.5, "50%"],
  [1, "All"],
] as const;
const QUOTE_EVERY_MS = 15_000;
const STEPS: readonly { key: Exclude<Step, "quote">; word: string }[] = [
  { key: "prepare", word: "Prepare" },
  { key: "sign", word: "Sign" },
  { key: "sent", word: "Sent" },
  { key: "done", word: "Confirmed" },
];
const BUSY: Record<Step, string> = { quote: "", prepare: "Preparing…", sign: "Signing…", sent: "Confirming…", done: "Done" };

const words = (code: string | undefined): string => (isPredictCode(code) ? PREDICT_ERRORS[code] : "The price could not be read. Try again in a moment.");
/** The trade's transaction on the public Devnet explorer. */
const explorer = (signature: string): string => `https://explorer.solana.com/tx/${signature}?cluster=devnet`;

type Note = { tone: "ok" | "wait" | "bad"; text: string; signature: string | null };
/** What the ticket says once the money path answers: one short line. */
function noteOf(outcome: PickOutcome, done: string): Note {
  if (outcome.state === "booked") return { tone: "ok", text: done, signature: outcome.signature };
  if (outcome.state === "failed") return { tone: "bad", text: "It did not land. Nothing was taken.", signature: outcome.signature };
  if (outcome.state === "unconfirmed") return { tone: "wait", text: "No answer yet. This page checks again, it never sends twice.", signature: null };
  return { tone: "wait", text: "Sent. Waiting for the chain.", signature: outcome.signature };
}

/**
 * WHO SIGNS (the demo wallet or the visitor's own): a signed-in visitor whose session wallet is a Solana address signs with
 * it by default, and can switch to this browser's demo wallet; a visitor with no session signs with the demo wallet, as
 * before. `own`: that address, or null. The switch is kept in this browser (`preferSigner`).
 */
export function useSigner(): { who: WalletKind; own: string | null; choose: (kind: WalletKind) => void } {
  const signedIn = useContext(WalletSessionContext)?.signedIn === true;
  const own = ownAddressOf({ signedIn, wallet: useViewerWallet() });
  // The server draws no preference (it cannot read this browser's storage): the own wallet first, the kept switch after.
  const preferred = useSyncExternalStore(subscribeSigner, preferredSigner, () => null);
  return { who: signerKind(own, preferred), own, choose: preferSigner };
}

/** The address a read asks after for the chosen signer, never making a demo wallet; null when there is none. */
async function readAddress(who: WalletKind, own: string | null): Promise<string | null> {
  if (who === "own") return own;
  return (await demoWallet({ make: false }))?.address ?? null;
}

/** The wallet a press signs with: the visitor's own (connected at the press) or this browser's demo wallet. */
async function pressWallet(who: WalletKind, own: string | null, make: boolean): Promise<TradeWallet | null> {
  if (who === "own" && own !== null) return ownWallet(own);
  return demoWallet({ make });
}

/**
 * The chip under the amount naming who signs, and the plain switch between the two (only for a visitor who has both).
 * A sample market says it is one, as before.
 */
export function SignerChip({ sample, who, own, busy, choose }: { sample: boolean; who: WalletKind; own: string | null; busy: boolean; choose: (kind: WalletKind) => void }) {
  if (sample) return <p className="pd-tf">sample market</p>;
  return (
    <p className="pd-tf pd-signer" data-who={who}>
      <span>{who === "own" ? "Your wallet" : "Demo wallet"} · Devnet test funds</span>
      {own === null ? null : (
        <button type="button" className="pd-signer-sw" disabled={busy} onClick={() => choose(who === "own" ? "demo" : "own")}>
          {who === "own" ? "Use demo wallet" : "Use your wallet"}
        </button>
      )}
    </p>
  );
}

/** What the chosen wallet holds in a market, by side (micro-units); read without making a demo wallet. */
function useHeld(market: string, again: number, who: WalletKind, own: string | null): { yes: bigint; no: bigint } {
  const [held, setHeld] = useState({ yes: 0n, no: 0n });
  useEffect(() => {
    let live = true;
    const read = () =>
      void readAddress(who, own)
        .then(async (address) => {
          // A switch to a wallet that holds nothing here shows nothing held, never the other wallet's holding.
          if (address === null) {
            if (live) setHeld({ yes: 0n, no: 0n });
            return;
          }
          const all = await walletPositions(address);
          const of = (side: PredictSide) => all.filter((one) => one.market === market && one.side === side && one.status === "open").reduce((sum, one) => sum + BigInt(one.tokens), 0n);
          if (live) setHeld({ yes: of("yes"), no: of("no") });
        })
        .catch(() => undefined);
    read();
    // Right after a booked trade the positions read can still miss it (the window would keep the old holding):
    // read once more a little later.
    const later = again === 0 ? null : setTimeout(read, 3_000);
    return () => {
      live = false;
      if (later !== null) clearTimeout(later);
    };
  }, [market, again, who, own]);
  return held;
}

/**
 * The ref for a ticket's note, which is brought into view when it changes (on a 320 px phone the sheet's body scrolls,
 * and "Done ... Receipt" would land under its bottom bar). `scroll-margin-bottom` keeps it clear of the bar's fade.
 */
function useShown<E extends HTMLElement = HTMLParagraphElement>(note: unknown) {
  const ref = useRef<E>(null);
  useEffect(() => {
    const el = ref.current;
    if (note !== null && el !== null && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "nearest" });
  }, [note]);
  return ref;
}

/** What a booked trade says, once, in place of the amount and the key (never a requote and a "Done" line stacked, two
 *  payouts for one pick, under a key still armed): the picked face, the pick, what it can win, one key. */
type Done = { title: string; lead: string; figure: string | null; side: PredictSide; signature: string | null };
type DoneWords = Omit<Done, "signature" | "side">;
const LANDED: DoneWords = { title: "Done", lead: "Your trade landed.", figure: null };

/** A typed amount in whole test dollars and cents, from $1 to `most`; null for anything else. */
export function amountOf(text: string, most: number): number | null {
  if (!/^\d{1,3}(\.\d{0,2})?$/.test(text)) return null;
  const n = Number(text);
  return Number.isFinite(n) && n >= 1 && n <= most ? Math.round(n * 100) / 100 : null;
}

/** `value`, once it has stood still for `ms`. */
function useSettled<T>(value: T, ms: number): T {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

export function PredictTicket({ market, now, start = "yes", onBooked, onClose }: { market: PredictMarketView; now: number; start?: PredictSide; onBooked?: () => void; onClose?: () => void }) {
  const sample = market.fixture === true;
  const amounts = market.round ? AMOUNTS_ROUND : AMOUNTS_DAY;
  const [side, setSide] = useState<PredictSide>(start);
  const [mode, setMode] = useState<Mode>("buy");
  const most = market.round ? MOST_ROUND : MOST_DAY;
  const [text, setText] = useState<string>(String(amounts[1]));
  const amount = useSettled(amountOf(text, most), 300);
  const outside = mode === "buy" && amountOf(text, most) === null ? `From $1 to $${most} a pick.` : null;
  const [part, setPart] = useState<number>(1);
  const [booked, setBooked] = useState(0);
  const { who, own, choose } = useSigner();
  const held = useHeld(market.id, booked, who, own);
  // Buy | Sell stands only for a wallet that holds something here (a first-time visitor's Sell would be a dead end of
  // "0.00 shares").
  const holds = held.yes > 0n || held.no > 0n;
  const [live, setLive] = useState<{ key: string; quote: PredictQuote | PredictSellQuote | null; why: string | null } | null>(null);
  const [step, setStep] = useState<Step>("quote");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const said = useShown(note);
  const [done, setDone] = useState<Done | null>(null);
  const landed = useShown<HTMLDivElement>(done);
  const shown = useYesPrice(market);
  const stop = useRef<AbortController | null>(null);
  const soon = Date.parse(market.opensAt) > now;
  const open = (market.status === "open" || market.status === "draft") && !soon && Date.parse(market.closesAt) > now;
  const name = pickName(market, side);
  const mine = side === "yes" ? held.yes : held.no;
  const partOf = (n: number) => (n === 1 ? mine : (mine * BigInt(Math.round(n * 100))) / 100n);
  // A part under one share sells only as the whole holding (the server's floor, `MIN_SELL_SHARES_MICRO`): such a key is off.
  const tooSmall = (n: number) => n !== 1 && partOf(n) < MIN_SELL_SHARES_MICRO;
  const shares = mode === "sell" ? partOf(tooSmall(part) ? 1 : part) : 0n;
  const key = mode === "buy" ? `${market.id}:buy:${side}:${amount ?? "none"}` : `${market.id}:sell:${side}:${shares}`;

  /** Follows the trade this browser keeps for the market (its bytes sent again, or its signature asked) to its answer:
   *  `which` names the wallet's own (another wallet's kept trade is never this one's). */
  const follow = (ctl: AbortController, words: DoneWords, which: KeptWhich): Promise<void> =>
    followPick(market.id, {
      ...which,
      signal: ctl.signal,
      onOutcome: (outcome) => {
        if (ctl.signal.aborted) return;
        if (outcome.state === "booked") finish(words, outcome.signature);
        else setNote(noteOf(outcome, ""));
      },
    }).then(
      () => undefined,
      (error: unknown) => {
        if (ctl.signal.aborted) return;
        setStep("quote");
        setNote({ tone: "bad", text: refusalWords(error), signature: null });
      },
    );
  const finish = (words: DoneWords, signature: string | null) => {
    setStep("done");
    setNote(null);
    setDone({ ...words, side, signature });
    setBooked((n) => n + 1);
    onBooked?.();
  };
  /** Back to the amount, for the next trade (the done state's key, a tab, a trader). */
  const fresh = () => {
    setDone(null);
    setNote(null);
    setStep("quote");
  };
  /** The switch between the two wallets: what the other wallet holds is read afresh, and the ticket starts on Buy. */
  const switchTo = (kind: WalletKind) => {
    choose(kind);
    setMode("buy");
    fresh();
  };
  const followRef = useRef(follow);
  useEffect(() => {
    followRef.current = follow;
  });

  /* A trade this browser kept and never heard back on resumes (the same bytes, or the signature). Never a second one. */
  useEffect(() => {
    if (sample) return;
    const kept = pendingFor(market.id, { kind: "trade" });
    if (kept === null) return;
    const ctl = new AbortController();
    stop.current = ctl;
    void Promise.resolve()
      .then(() => {
        if (ctl.signal.aborted) return;
        setBusy(true);
        setStep("sent");
        setNote(noteOf(kept.signature === null ? { state: "unconfirmed" } : { state: "pending", signature: kept.signature }, ""));
        return followRef.current(ctl, LANDED, { kind: "trade", signer: signerOf(kept) });
      })
      .finally(() => {
        if (!ctl.signal.aborted) setBusy(false);
      });
    return () => ctl.abort();
  }, [sample, market.id]);
  useEffect(() => () => stop.current?.abort(), []);

  /** The press: buy with the chosen wallet, the visitor's own or this browser's demo wallet (made on the first buy). */
  const buy = async (quote: PredictQuote) => {
    if (amount === null) return;
    const ctl = new AbortController();
    stop.current?.abort();
    stop.current = ctl;
    setBusy(true);
    setNote(null);
    setStep("prepare");
    const words: DoneWords = { title: `You're on ${name}`, lead: "To win", figure: dollars(quote.tokensOut) };
    try {
      const wallet = await pressWallet(who, own, true);
      if (wallet === null) {
        setStep("quote");
        setNote({ tone: "bad", text: "This browser keeps no storage, so it cannot hold a wallet.", signature: null });
        return;
      }
      const outcome = await placePick({ market: market.id, side, amount, minOut: quote.minOut, wallet }, { signal: ctl.signal, onStep: (one) => !ctl.signal.aborted && setStep(one) });
      if (ctl.signal.aborted) return;
      if (outcome.state === "booked") {
        finish(words, outcome.signature);
        track("zterm_prediction_confirmed", { market_id: market.id, side, wallet_kind: wallet.kind, amount_usd: amount });
      } else setNote(noteOf(outcome, ""));
      if (outcome.state === "pending" || outcome.state === "unconfirmed") await follow(ctl, words, { kind: "trade", signer: { kind: wallet.kind, address: wallet.address } });
    } catch (error) {
      if (ctl.signal.aborted) return;
      setStep("quote");
      setNote({ tone: "bad", text: refusalWords(error), signature: null });
    } finally {
      if (!ctl.signal.aborted) setBusy(false);
    }
  };

  /** The press on Sell: the shares the wallet holds on the picked trader, at no less than the quote's `minOut`. */
  const sellIt = async (quote: PredictSellQuote) => {
    const ctl = new AbortController();
    stop.current?.abort();
    stop.current = ctl;
    setBusy(true);
    setNote(null);
    setStep("prepare");
    const words: DoneWords = { title: "Sold", lead: "You got", figure: dollars(quote.dollarsOut) };
    try {
      const wallet = await pressWallet(who, own, false);
      if (wallet === null) {
        setStep("quote");
        setNote({ tone: "bad", text: "This browser no longer holds the demo wallet that picked here.", signature: null });
        return;
      }
      const outcome = await placeSell({ market: market.id, side, shares: quote.sharesIn, minOut: quote.minOut, wallet }, { signal: ctl.signal, onStep: (one) => !ctl.signal.aborted && setStep(one) });
      if (ctl.signal.aborted) return;
      if (outcome.state === "booked") finish(words, outcome.signature);
      else setNote(noteOf(outcome, ""));
      if (outcome.state === "pending" || outcome.state === "unconfirmed") await follow(ctl, words, { kind: "trade", signer: { kind: wallet.kind, address: wallet.address } });
    } catch (error) {
      if (ctl.signal.aborted) return;
      setStep("quote");
      setNote({ tone: "bad", text: refusalWords(error), signature: null });
    } finally {
      if (!ctl.signal.aborted) setBusy(false);
    }
  };

  const press = (quote: PredictQuote | PredictSellQuote) => {
    if (busy || sample) return;
    // A trade this wallet already keeps for this market is followed, never joined by a second one. Another wallet's kept
    // trade (the demo wallet's, before a switch to the visitor's own) holds nothing up.
    const kept = pendingFor(market.id, { kind: "trade", signer: { kind: who, address: who === "own" ? own : null } });
    if (kept !== null) {
      const ctl = new AbortController();
      stop.current?.abort();
      stop.current = ctl;
      setBusy(true);
      setStep("sent");
      void follow(ctl, LANDED, { kind: "trade", signer: signerOf(kept) }).finally(() => !ctl.signal.aborted && setBusy(false));
      return;
    }
    if (quote.action === "sell") void sellIt(quote);
    else void buy(quote);
  };

  /* The quote: asked when the pick changes and again every 15 s. A sample market, or a sell of nothing, never asks. */
  useEffect(() => {
    if (sample || !open || (mode === "sell" && shares === 0n) || (mode === "buy" && amount === null)) return;
    let alive = true;
    const body = mode === "buy" ? { market: market.id, side, amount: microText(amount ?? 0) ?? "0" } : { market: market.id, side, amount: shares.toString(), action: "sell" };
    const read = () => {
      void fetch("/api/v2/predict/quote", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
        .then(async (response) => {
          const answer = (await response.json().catch(() => null)) as ((PredictQuote | PredictSellQuote) & { error?: { predict?: string } }) | null;
          if (!alive) return;
          const ok = response.ok && answer !== null && ("dollarsOut" in answer || "tokensOut" in answer);
          if (ok) sawPrice(market.id, side === "yes" ? answer.priceBefore : 1 - answer.priceBefore);
          setLive(ok ? { key, quote: answer, why: null } : { key, quote: null, why: words(answer?.error?.predict) });
        })
        .catch(() => {
          if (alive) setLive({ key, quote: null, why: words(undefined) });
        });
    };
    read();
    const again = setInterval(read, QUOTE_EVERY_MS);
    return () => {
      alive = false;
      clearInterval(again);
    };
    // `booked`: the trade just booked moved the price, so the quote is read again at once, not 15 s later.
  }, [sample, open, market.id, mode, side, amount, shares, key, booked]);

  if (!open && !soon) return <Closed market={market} now={now} />;

  const quote = sample && mode === "buy" ? (amount === null ? null : sampleQuote(market, side, amount, now)) : live?.key === key ? live.quote : null;
  const why = live?.key === key ? live.why : null;
  // The side prices follow the live quote's chain read when there is one: the stored price is a minute's reading.
  const price = quote !== null ? (quote as { priceBefore: number }).priceBefore : null;
  const yes = price === null ? shown : side === "yes" ? price : 1 - price;
  const sell = quote !== null && "dollarsOut" in quote ? quote : null;
  const buyQuote = quote !== null && "tokensOut" in quote ? quote : null;
  // The part a sell takes as its keys show it: a part under the floor sells the whole holding, so "All" is the one lit.
  const partShown = tooSmall(part) ? 1 : part;
  const doneFace = done === null ? undefined : pickSubject(market, done.side);

  return (
    <section className="pd-tk" aria-label="Trade" data-step={step} data-side={side} data-pvp={pickSubject(market, "yes") === undefined ? undefined : ""}>
      {holds || mode === "sell" ? (
        <span className="pd-tabs pd-mode" role="group" aria-label="Buy or sell">
          {(["buy", "sell"] as const).map((one) => (
            <button key={one} type="button" className={one === mode ? "on" : undefined} aria-pressed={one === mode} disabled={busy} onClick={() => { setMode(one); fresh(); }}>
              {one === "buy" ? "Buy" : "Sell"}
            </button>
          ))}
        </span>
      ) : null}

      <div className="pd-pick" role="group" aria-label="Who makes more PnL?">
        {(["yes", "no"] as const).map((one) => {
          const subject = pickSubject(market, one);
          return (
            <button key={one} type="button" className="pd-sb" data-side={one} aria-pressed={one === side} disabled={busy} onClick={() => { setSide(one); fresh(); }}>
              {/* Asked at the card's own size (56), so the window draws the very picture the card already loaded, from the
                  browser's cache; the sheet draws it at 44 (a 44 or 72 would ask a second size, which a slow image host
                  can fail, and initials would stand where the photo had just been). */}
              {subject === undefined ? null : <Face h={seedOf(subject)} src={subject.face} s={56} />}
              <b>
                <Handle name={pickName(market, one)} />
              </b>
              <span className="pd-sp">{yes === null ? null : cents(one === "yes" ? yes : 1 - yes)}</span>
            </button>
          );
        })}
      </div>

      {soon ? (
        <p className="pd-said" role="status">
          Opens in {span(Date.parse(market.opensAt) - now)}.
        </p>
      ) : done !== null ? (
        <div ref={landed} className="pd-done" role="status" aria-live="polite" data-side={done.side}>
          {doneFace === undefined ? null : <Face h={seedOf(doneFace)} src={doneFace.face} s={56} />}
          <b className="pd-done-t">{done.title}</b>
          <p className="pd-done-s">
            {done.lead}
            {done.figure === null ? null : <b>{done.figure}</b>}
          </p>
          <button
            type="button"
            className="pk-bt pk-pri pd-go"
            data-side={done.side}
            onClick={() => {
              if (onClose !== undefined) return onClose();
              if (mode === "sell" && mine === 0n) setMode("buy");
              fresh();
            }}
          >
            Done
          </button>
          {done.signature === null ? null : (
            <a className="pd-rc" href={explorer(done.signature)} target="_blank" rel="noopener noreferrer" aria-label="Receipt on the Devnet explorer" title="Receipt on the Devnet explorer">
              <i>i</i>
            </a>
          )}
        </div>
      ) : (
        <>
          {mode === "buy" ? (
            <>
              <label className="pd-big">
                <span aria-hidden="true">$</span>
                <input
                  inputMode="decimal"
                  autoComplete="off"
                  aria-label="Amount in test dollars"
                  value={text}
                  disabled={busy}
                  onChange={(e) => setText(e.target.value.replace(/[^0-9.]/g, "").slice(0, 6))}
                />
              </label>
              <SignerChip sample={sample} who={who} own={own} busy={busy} choose={switchTo} />
              <span className="pd-keys" role="group" aria-label="Amount">
                {amounts.map((n) => (
                  <button key={n} type="button" className={String(n) === text ? "on" : undefined} aria-pressed={String(n) === text} disabled={busy} onClick={() => setText(String(n))}>
                    ${n}
                  </button>
                ))}
              </span>
            </>
          ) : (
            <>
              <p className="pd-big" aria-label="Shares to sell">
                <b>{tokens(shares.toString()) ?? "0"}</b>
                {/* What the wallet holds, beside the part sold (not only the slice). */}
                <span>{mine === 0n || shares === mine ? "shares" : `of ${tokens(mine.toString()) ?? "0"} shares`}</span>
              </p>
              <SignerChip sample={sample} who={who} own={own} busy={busy} choose={switchTo} />
              <span className="pd-keys" role="group" aria-label="How much to sell">
                {/* A part under one share is not offered at all (never a grey key with no reason). */}
                {PARTS.filter(([n]) => mine === 0n || !tooSmall(n)).map(([n, word]) => (
                  <button key={word} type="button" className={n === partShown ? "on" : undefined} aria-pressed={n === partShown} disabled={busy || mine === 0n} onClick={() => setPart(n)}>
                    {word}
                  </button>
                ))}
              </span>
            </>
          )}

          {/* ONE line of a fixed height between the amount and the key: what the pick can win, or where the trade stands,
              or why it cannot go (so the sheet never jumps when a message appears). */}
          <p ref={said} className="pd-slot" role="status" aria-live="polite" data-tone={note !== null ? note.tone : outside !== null || (why !== null && quote === null) ? "bad" : undefined}>
            {note !== null ? (
              <>
                {note.text}
                {note.signature === null ? null : (
                  <a href={explorer(note.signature)} target="_blank" rel="noopener noreferrer">
                    Receipt
                  </a>
                )}
              </>
            ) : mode === "sell" && mine === 0n ? (
              `You hold no ${name} shares.`
            ) : outside !== null ? (
              outside
            ) : buyQuote !== null ? (
              <>
                To win <b className="pd-win">{dollars(buyQuote.tokensOut)}</b>
              </>
            ) : sell !== null ? (
              <>
                You get <b className="pd-win">{dollars(sell.dollarsOut)}</b>
              </>
            ) : (
              (why ?? "Reading the price.")
            )}
          </p>

          <button
            type="button"
            className="pk-bt pk-pri pd-go"
            data-mode={mode}
            data-side={side}
            disabled={sample || busy || (mode === "buy" ? buyQuote === null : sell === null)}
            aria-busy={busy}
            onClick={() => {
              if (quote !== null) press(quote);
            }}
          >
            {/* A sample market quotes but never trades: its key says so instead of standing grey. */}
            {busy ? BUSY[step] : sample ? "Sample market: no trading" : `${mode === "buy" ? "Buy" : "Sell"} ${name}`}
          </button>
        </>
      )}

    </section>
  );
}

/** A market that takes no picks, under its card on the market page: what this browser's demo wallet holds in it, and on a
 *  settled market the claim key. Where it stands and who won are the card's and the result's (one design, no small
 *  print): a visitor who never picked
 *  sees nothing here, and the empty box is not drawn. */
function Closed({ market }: { market: PredictMarketView; now: number }) {
  const won = market.status === "resolved" ? (market.result?.side ?? null) : null;
  return (
    <section className="pd-tk pd-tk-shut" aria-label="Your pick">
      {market.fixture === true || market.status === "void" ? null : <Mine market={market} settled={won !== null} />}
    </section>
  );
}

/**
 * What this browser's demo wallet holds in a closed market, and the claim on a settled one. It never makes a demo wallet
 * (a visitor who never picked sees nothing here). A claim kept and unanswered resumes the way a pick does.
 */
function Mine({ market, settled }: { market: PredictMarketView; settled: boolean }) {
  const [mine, setMine] = useState<PredictPosition | null>(null);
  const [step, setStep] = useState<Step>("quote");
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<Note | null>(null);
  const said = useShown(note);
  const stop = useRef<AbortController | null>(null);
  /**
   * A claim this page saw booked. "Booked" comes only from a finalized read of the claim, so the pick reads as claimed
   * at once; the positions read that follows can still answer "claimable" for a few seconds (never "Claimed." under
   * "It won: $9.49 to claim" and the key), and never turns it back.
   */
  const claimedHere = useRef(false);
  const asClaimed = (one: PredictPosition | null): PredictPosition | null =>
    one === null || !claimedHere.current || one.status !== "claimable" ? one : { ...one, status: "claimed", tokens: "0", claimable: "0", received: one.claimable };
  const booked = () => {
    claimedHere.current = true;
    setMine(asClaimed);
  };

  const { who, own } = useSigner();
  /** The wallet that holds the pick shown, which is the one that claims it: the chosen wallet first, then the other one
   *  (a pick made with the demo wallet before the visitor signed in is still theirs to see and claim). */
  const [holder, setHolder] = useState<WalletKind>(who);
  const read = async (ctl: AbortController) => {
    const order: WalletKind[] = own === null ? ["demo"] : who === "own" ? ["own", "demo"] : ["demo", "own"];
    try {
      let asked = false;
      for (const kind of order) {
        const address = await readAddress(kind, own);
        if (address === null) continue;
        asked = true;
        const found = (await walletPositions(address)).find((one) => one.market === market.id) ?? null;
        if (ctl.signal.aborted) return;
        if (found !== null) {
          setHolder(kind);
          setMine(asClaimed(found));
          return;
        }
      }
      if (asked && !ctl.signal.aborted) setMine(null);
    } catch {
      // No pick shown is the honest answer when the read fails.
    }
  };
  const follow = (ctl: AbortController, which: KeptWhich) =>
    followPick(market.id, {
      ...which,
      signal: ctl.signal,
      onOutcome: (outcome) => {
        if (ctl.signal.aborted) return;
        if (outcome.state === "booked") {
          booked();
          setStep("done");
          track("zterm_claim_confirmed", { market_id: market.id, wallet_kind: holder });
        }
        setNote(claimNote(outcome, holder));
      },
    }).then(
      async (last) => {
        if (last?.state === "booked") await read(ctl);
      },
      (error: unknown) => {
        if (ctl.signal.aborted) return;
        setStep("quote");
        setNote({ tone: "bad", text: refusalWords(error), signature: null });
      },
    );
  const reads = useRef({ read, follow });
  useEffect(() => {
    reads.current = { read, follow };
  });

  useEffect(() => {
    const ctl = new AbortController();
    stop.current = ctl;
    void Promise.resolve().then(async () => {
      if (ctl.signal.aborted) return;
      await reads.current.read(ctl);
      const kept = pendingFor(market.id, { kind: "claim" });
      if (kept === null || ctl.signal.aborted) return;
      setBusy(true);
      setStep("sent");
      await reads.current.follow(ctl, { kind: "claim", signer: signerOf(kept) });
      if (!ctl.signal.aborted) setBusy(false);
    });
    return () => ctl.abort();
    // `who`, `own`: a switch of wallet, or a sign-in, reads what the other wallet holds here.
  }, [market.id, who, own]);

  const claim = async () => {
    if (busy) return;
    const ctl = new AbortController();
    stop.current?.abort();
    stop.current = ctl;
    setBusy(true);
    setNote(null);
    setStep("prepare");
    try {
      const wallet = await pressWallet(holder, own, false);
      if (wallet === null) {
        setStep("quote");
        setNote({ tone: "bad", text: "This browser no longer holds the demo wallet that picked here.", signature: null });
        return;
      }
      const outcome = await claimWinnings({ market: market.id, wallet }, { signal: ctl.signal, onStep: (one) => !ctl.signal.aborted && setStep(one) });
      if (ctl.signal.aborted) return;
      setNote(claimNote(outcome, wallet.kind));
      if (outcome.state === "booked") {
        booked();
        track("zterm_claim_confirmed", { market_id: market.id, wallet_kind: wallet.kind });
        await read(ctl);
      }
      else if (outcome.state === "pending" || outcome.state === "unconfirmed") await follow(ctl, { kind: "claim", signer: { kind: wallet.kind, address: wallet.address } });
    } catch (error) {
      if (ctl.signal.aborted) return;
      setStep("quote");
      setNote({ tone: "bad", text: refusalWords(error), signature: null });
    } finally {
      if (!ctl.signal.aborted) setBusy(false);
    }
  };

  if (mine === null && note === null) return null;
  const label = mine === null ? null : pickName(market, mine.side);
  const reached = STEPS.findIndex((one) => one.key === step);
  return (
    <div className="pd-mine" aria-label="Your pick in this market">
      {mine === null ? null : (
        <p className="pd-said">
          {/* A claim burns the tokens: a claimed pick never reads "0.00 tokens". */}
          <span className="pk-lab">Your pick</span> {mine.tokens === "0" ? null : <>{tokens(mine.tokens)} shares of </>}<b>{label}</b>
          {mine.cost === "0" ? null : <>, {dollars(mine.cost)} paid</>}.{" "}
          {mine.status === "lost" ? "It did not win." : mine.status === "claimed" ? (dollars(mine.received) === null ? "Claimed." : `Claimed: you received ${dollars(mine.received)}.`) : mine.status === "claimable" ? `It won: ${dollars(mine.claimable) ?? ""} to claim.` : settled ? "" : "It pays if it wins."}
        </p>
      )}
      {settled && mine?.status === "claimable" ? (
        <>
          <button type="button" className="pk-bt pk-pri pd-go" data-side={mine.side} disabled={busy} aria-busy={busy} onClick={() => void claim()}>
            {busy ? (step === "sent" ? "Waiting for your claim…" : "Claiming…") : `Claim ${dollars(mine.claimable) ?? ""}`}
          </button>
          <p className="pd-fine">{holder === "own" ? "The test dollars go to your wallet." : "The test dollars go to this browser's demo wallet."} PNL pays the network fee.</p>
        </>
      ) : null}
      {step === "quote" ? null : (
        <ol className="pd-steps" aria-label="Steps">
          {STEPS.map((one, i) => (
            <li key={one.key} data-state={i < reached || (step === "done" && i === reached) ? "done" : i === reached ? "now" : undefined}>
              {one.word}
            </li>
          ))}
        </ol>
      )}
      {note === null ? null : (
        <p ref={said} className="pd-said pd-note" role="status" aria-live="polite" data-tone={note.tone}>
          {note.text}
          {note.signature === null ? null : (
            <>
              {" "}
              <a href={explorer(note.signature)} target="_blank" rel="noopener noreferrer">
                See it on the Devnet explorer
              </a>
            </>
          )}
        </p>
      )}
    </div>
  );
}

/** What the claim key says once the money path answers. */
function claimNote(outcome: PickOutcome, holder: WalletKind): Note {
  if (outcome.state === "booked") return { tone: "ok", text: holder === "own" ? "The test dollars are in your wallet." : "The test dollars are in this browser's demo wallet.", signature: outcome.signature };
  if (outcome.state === "failed") return { tone: "bad", text: "The claim did not land on the chain. Your winnings are still there to claim.", signature: outcome.signature };
  if (outcome.state === "unconfirmed") return { tone: "wait", text: "The network did not answer when your claim went out. This page sends the same signed claim again and checks.", signature: null };
  return { tone: "wait", text: "Sent. The chain has not confirmed the claim yet; this page keeps asking.", signature: outcome.signature };
}
