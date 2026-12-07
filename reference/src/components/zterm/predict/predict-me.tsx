"use client";

import NextLink from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";

import type { PredictMarketView, PredictPosition, PredictPositionStatus } from "@/lib/predict/contract";
import { zPath } from "@/lib/v2/z-path";

import { MeTabs } from "../me-tabs";
import { countedSigned } from "../money";
import { dollars, marketTitle, pickName, tokens } from "./predict-format";
import { POSITIONS_EVENT } from "./predict-pick";
import { claimWinnings, demoWallet, followPick, pendingFor, refusalWords, signerOf, walletPositions, type PickOutcome, type PickStep, type TradeWallet } from "./predict-trade";

import "@/styles/zterm-ui-me-picks.css";

/**
 * ME · MY PICKS: the visitor's Predict picks on /me?tab=picks, beside My passes, drawn only while Predict's switch
 * holds `read`. Two wallets can hold them: the test wallet this browser keeps (predict-trade.ts `demoWallet`, never made
 * here) and, signed in, the session's own wallet. Each is read through the public positions read (POST
 * /api/v2/predict/positions); the market's question and the picked side are worded as the hub words them, from the hub's
 * own list (GET /api/v2/predict/markets), else the stored question. Every figure is Devnet test dollars, and the page says so.
 *
 * A claimable pick of this browser's test wallet claims here, through the ticket's own `claimWinnings` (kept before the
 * send, the same bytes on a lost answer). A pick of the session's own wallet is read only: it links to its market.
 */
export type PickWallet = "demo" | "own";
export type MyPick = PredictPosition & { wallet: PickWallet };
export type PicksRead = {
  picks: MyPick[];
  /** The hub's markets by id, for the question and the side as the hub words them. Empty when that read failed. */
  markets: ReadonlyMap<string, PredictMarketView>;
  /** Wallets whose read failed (their picks are absent, never "none"). */
  unread: PickWallet[];
};

/** A Solana address as the positions read takes it; anything else is never sent. */
const SOLANA_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const ORDER: Record<PredictPositionStatus, number> = { claimable: 0, open: 1, claimed: 2, lost: 3 };

export const WORDS = {
  tab: "Your picks",
  test: "Devnet test funds",
  testLine: "Test dollars on Solana Devnet. Not real money.",
  reading: "Reading your picks",
  unread: "Your picks could not be read just now.",
  partUnread: { demo: "This browser's test wallet could not be read just now.", own: "Your wallet's picks could not be read just now." },
  retry: "Try again",
  none: "No picks yet.",
  go: "Make a pick",
  figures: { open: "Open picks", inPlay: "In play", toClaim: "To claim" },
  wallet: { demo: "This browser", own: "Your wallet" },
  picked: "Your pick",
  shares: "Shares",
  paid: "Paid",
  status: { open: "Open", claimable: "Won", claimed: "Claimed", lost: "Lost" } satisfies Record<PredictPositionStatus, string>,
  claim: (amount: string) => `Claim ${amount}`,
  claiming: "Claiming…",
  waiting: "Waiting for your claim…",
  claimed: "Claimed. The test dollars are in this browser's test wallet.",
  failed: "The claim did not land. Your winnings are still there to claim.",
  sent: "Sent. It settles by itself; this page keeps asking.",
  noWallet: "This browser no longer holds the test wallet that picked.",
  open: "Open market",
} as const;

/** The hub's list, once, for the words of each market; a failed read words nothing (the stored question stands). */
async function readMarkets(fetcher: typeof fetch): Promise<ReadonlyMap<string, PredictMarketView>> {
  try {
    const response = await fetcher("/api/v2/predict/markets", { cache: "no-store", credentials: "same-origin" });
    if (!response.ok) return new Map();
    const body = (await response.json()) as { markets?: unknown };
    return new Map(Array.isArray(body.markets) ? (body.markets as PredictMarketView[]).map((one) => [one.id, one] as const) : []);
  } catch {
    return new Map();
  }
}

/** Claimable first, then open, claimed and lost; within a kind the larger stake first. */
function byState(a: MyPick, b: MyPick): number {
  const larger = BigInt(b.cost) - BigInt(a.cost);
  return ORDER[a.status] - ORDER[b.status] || (larger > 0n ? 1 : larger < 0n ? -1 : 0);
}

/**
 * The visitor's picks: this browser's test wallet (never made here) and `own`, the session's wallet, read at once and again
 * when a trade window books a trade (`POSITIONS_EVENT`). `undefined` while reading, `null` when every read failed. A claim this
 * page saw booked stays claimed though a positions read that trails it still says claimable (the ticket's own rule).
 */
export function useMyPicks({ on, own, fetcher = fetch }: { on: boolean; own: string | null; fetcher?: typeof fetch }): {
  read: PicksRead | null | undefined;
  refresh: () => void;
  claimedHere: (market: string) => void;
} {
  const [read, setRead] = useState<PicksRead | null | undefined>(undefined);
  const [turn, setTurn] = useState(0);
  const claimed = useRef(new Set<string>());
  const asClaimed = useCallback((one: MyPick): MyPick => (one.wallet === "demo" && one.status === "claimable" && claimed.current.has(one.market) ? { ...one, status: "claimed", tokens: "0", claimable: "0", received: one.claimable } : one), []);
  useEffect(() => {
    if (!on) return;
    let live = true;
    const ask = async () => {
      const demo = await demoWallet({ make: false }).catch(() => null);
      const ownAddress = own !== null && SOLANA_ADDRESS.test(own) && own !== demo?.address ? own : null;
      const asked: [PickWallet, string][] = [...(demo === null ? [] : [["demo", demo.address] as [PickWallet, string]]), ...(ownAddress === null ? [] : [["own", ownAddress] as [PickWallet, string]])];
      // An answer that is no list of positions (a proxy's page, say) is a failed read, never "no picks".
      const answers = await Promise.all(
        asked.map(([wallet, address]) =>
          walletPositions(address, fetcher)
            .then((all) => {
              if (!Array.isArray(all)) throw new Error("no positions");
              return all.map((one): MyPick => ({ ...one, wallet }));
            })
            .catch((): PickWallet => wallet),
        ),
      );
      const picks = answers.flatMap((one) => (typeof one === "string" ? [] : one));
      const unread = answers.filter((one): one is PickWallet => typeof one === "string");
      if (!live) return;
      if (asked.length > 0 && unread.length === asked.length) {
        setRead((held) => held ?? null);
        return;
      }
      const markets = picks.length === 0 ? new Map<string, PredictMarketView>() : await readMarkets(fetcher);
      if (live) setRead({ picks: picks.map(asClaimed).sort(byState), markets, unread });
    };
    void ask();
    window.addEventListener(POSITIONS_EVENT, ask);
    return () => {
      live = false;
      window.removeEventListener(POSITIONS_EVENT, ask);
    };
  }, [on, own, turn, fetcher, asClaimed]);
  const refresh = useCallback(() => setTurn((n) => n + 1), []);
  const claimedHere = useCallback(
    (market: string) => {
      claimed.current.add(market);
      setRead((held) => (held == null ? held : { ...held, picks: held.picks.map(asClaimed).sort(byState) }));
    },
    [asClaimed],
  );
  return { read: on ? read : undefined, refresh, claimedHere };
}

/** A pick's market page. */
export const pickHref = (pick: Pick<PredictPosition, "slug">): string => zPath(`/v2/predict/${encodeURIComponent(pick.slug)}`);
/** The market's question as the hub words it, else the stored one. */
export const pickQuestion = (pick: PredictPosition, market: PredictMarketView | undefined): string => (market === undefined ? pick.question : marketTitle(market));
/** The side picked as the hub words it: the trader's name on a player-versus-player market, else Yes or No. */
export const pickSide = (pick: PredictPosition, market: PredictMarketView | undefined): string => (market === undefined ? (pick.side === "yes" ? "Yes" : "No") : pickName(market, pick.side));
/** The pick's state in words, with its amount where it has one: "Won $9.49", "Claimed $9.49". */
export function pickState(pick: PredictPosition): string {
  if (pick.status === "claimable") return `${WORDS.status.claimable} ${dollars(pick.claimable) ?? ""}`.trim();
  if (pick.status === "claimed") return `${WORDS.status.claimed} ${dollars(pick.received) ?? ""}`.trim();
  return WORDS.status[pick.status];
}

/**
 * A claim of a settled pick with the wallet that picked: built by the server for the winning side (PNL pays the fee), signed
 * by `wallet`, kept before the send and followed to its finalized answer (predict-trade.ts `claimWinnings`, `followPick`).
 * Takes any `TradeWallet`, so the session's own wallet can claim here the day it signs (built elsewhere).
 */
export async function claimPick(market: string, wallet: TradeWallet, { onStep, signal }: { onStep?: (step: PickStep) => void; signal?: AbortSignal } = {}): Promise<PickOutcome> {
  const outcome = await claimWinnings({ market, wallet }, { onStep, signal });
  if (outcome.state !== "pending" && outcome.state !== "unconfirmed") return outcome;
  return (await followPick(market, { signal, kind: "claim", signer: { kind: wallet.kind, address: wallet.address } })) ?? outcome;
}

export function MyPicks({ wallet, passes }: { wallet: string | null; passes: boolean }) {
  const { read, refresh, claimedHere } = useMyPicks({ on: true, own: wallet });
  return (
    <div className="ppm mpk">
      <MeTabs tab="picks" passes={passes} picks label={WORDS.tab} />
      <p className="mpk-test" role="note">
        <b>{WORDS.test}</b>
        <span>{WORDS.testLine}</span>
      </p>
      {read === undefined ? (
        <p className="ppm-said dim" role="status">
          {WORDS.reading}
        </p>
      ) : read === null ? (
        <p className="ppm-said" role="alert">
          {WORDS.unread}
          <button type="button" className="pk-bt pk-sm" onClick={refresh}>
            {WORDS.retry}
          </button>
        </p>
      ) : (
        <PickList read={read} claimedHere={claimedHere} />
      )}
    </div>
  );
}

function PickList({ read, claimedHere }: { read: PicksRead; claimedHere: (market: string) => void }) {
  const live = read.picks.filter((one) => one.status === "open");
  const inPlay = live.reduce((total, one) => total + BigInt(one.cost), 0n);
  const toClaim = read.picks.reduce((total, one) => total + (one.status === "claimable" ? BigInt(one.claimable) : 0n), 0n);
  const both = new Set(read.picks.map((one) => one.wallet)).size > 1;
  return (
    <>
      {read.unread.map((one) => (
        <p key={one} className="ppm-said" role="alert">
          {WORDS.partUnread[one]}
        </p>
      ))}
      {read.picks.length === 0 ? (
        <p className="ppm-said mpk-none">
          {WORDS.none}
          <NextLink className="pk-bt pk-sm pk-pri mpk-go" href={zPath("/v2/predict")} prefetch={false}>
            {WORDS.go}
          </NextLink>
        </p>
      ) : (
        <>
          <div className="ppm-figs">
            {(
              [
                [WORDS.figures.open, live.length.toLocaleString("en-US")],
                [WORDS.figures.inPlay, dollars(inPlay.toString()) ?? countedSigned(0)],
                [WORDS.figures.toClaim, dollars(toClaim.toString()) ?? countedSigned(0)],
              ] as const
            ).map(([label, value]) => (
              <span key={label} className="ppm-fig">
                <span className="pk-lab">{label}</span>
                <b>{value}</b>
              </span>
            ))}
          </div>
          <ul className="mpk-list">
            {read.picks.map((pick) => (
              <PickRow key={`${pick.wallet}:${pick.market}:${pick.side}`} pick={pick} market={read.markets.get(pick.market)} tagged={both} claimedHere={claimedHere} />
            ))}
          </ul>
        </>
      )}
    </>
  );
}

function PickRow({ pick, market, tagged, claimedHere }: { pick: MyPick; market: PredictMarketView | undefined; tagged: boolean; claimedHere: (market: string) => void }) {
  const href = pickHref(pick);
  return (
    <li className="mpk-row" data-state={pick.status} data-side={pick.side}>
      <NextLink className="mpk-q" href={href} prefetch={false}>
        <b>{pickQuestion(pick, market)}</b>
        <span>
          {WORDS.picked} <i>{pickSide(pick, market)}</i>
          {tagged ? <em className="mpk-w">{WORDS.wallet[pick.wallet]}</em> : null}
        </span>
      </NextLink>
      {/* A claimed or lost pick holds no shares: the cell stays, empty, so the row's tracks never shift. */}
      <span className="mpk-fig mpk-sh">
        {pick.tokens === "0" ? null : (
          <>
            <span className="pk-lab">{WORDS.shares}</span>
            <b>{tokens(pick.tokens)}</b>
          </>
        )}
      </span>
      <span className="mpk-fig mpk-pd">
        <span className="pk-lab">{WORDS.paid}</span>
        <b>{pick.cost === "0" ? null : dollars(pick.cost)}</b>
      </span>
      <span className="mpk-st" data-state={pick.status}>
        {pickState(pick)}
      </span>
      <span className="mpk-act">
        {pick.status === "claimable" && pick.wallet === "demo" ? (
          <ClaimKey pick={pick} claimedHere={claimedHere} />
        ) : pick.status === "claimable" ? (
          <NextLink className="pk-bt pk-sm mpk-k" href={href} prefetch={false}>
            {WORDS.open}
          </NextLink>
        ) : null}
      </span>
    </li>
  );
}

type Said = { tone: "ok" | "wait" | "bad"; text: string };
const outcomeSaid = (outcome: PickOutcome): Said =>
  outcome.state === "booked" ? { tone: "ok", text: WORDS.claimed } : outcome.state === "failed" ? { tone: "bad", text: WORDS.failed } : { tone: "wait", text: WORDS.sent };

/** The claim of this browser's test wallet's winning pick: the key, its step and what came of it. A claim kept from an
 *  earlier press (here or on the market's page) is followed, never built twice. */
function ClaimKey({ pick, claimedHere }: { pick: MyPick; claimedHere: (market: string) => void }) {
  // A claim kept from an earlier press stands as sent from the first paint (rows are drawn only after the browser's read).
  const [step, setStep] = useState<PickStep | null>(() => (pendingFor(pick.market, { kind: "claim" }) === null ? null : "sent"));
  const [said, setSaid] = useState<Said | null>(null);
  const stop = useRef<AbortController | null>(null);
  const land = useCallback(
    (outcome: PickOutcome) => {
      setSaid(outcomeSaid(outcome));
      if (outcome.state === "booked") {
        claimedHere(pick.market);
        window.dispatchEvent(new Event(POSITIONS_EVENT));
      }
    },
    [claimedHere, pick.market],
  );
  useEffect(() => {
    const kept = pendingFor(pick.market, { kind: "claim" });
    if (kept === null) return;
    const ctl = new AbortController();
    stop.current = ctl;
    void followPick(pick.market, { signal: ctl.signal, kind: "claim", signer: signerOf(kept) }).then(
      (last) => {
        if (ctl.signal.aborted) return;
        setStep(null);
        if (last !== null) land(last);
      },
      (error: unknown) => {
        if (ctl.signal.aborted) return;
        setStep(null);
        setSaid({ tone: "bad", text: refusalWords(error) });
      },
    );
    return () => ctl.abort();
  }, [pick.market, land]);
  useEffect(() => () => stop.current?.abort(), []);

  const press = async () => {
    if (step !== null) return;
    const ctl = new AbortController();
    stop.current?.abort();
    stop.current = ctl;
    setSaid(null);
    setStep("prepare");
    try {
      const wallet = await demoWallet({ make: false });
      if (wallet === null) {
        setSaid({ tone: "bad", text: WORDS.noWallet });
        return;
      }
      const outcome = await claimPick(pick.market, wallet, { signal: ctl.signal, onStep: (one) => !ctl.signal.aborted && setStep(one) });
      if (!ctl.signal.aborted) land(outcome);
    } catch (error) {
      if (!ctl.signal.aborted) setSaid({ tone: "bad", text: refusalWords(error) });
    } finally {
      if (!ctl.signal.aborted) setStep(null);
    }
  };

  const busy = step !== null;
  return (
    <>
      <button type="button" className="pk-bt pk-pri mpk-k" disabled={busy} aria-busy={busy} onClick={() => void press()}>
        {!busy ? WORDS.claim(dollars(pick.claimable) ?? "") : step === "sent" ? WORDS.waiting : WORDS.claiming}
      </button>
      {said === null ? null : (
        <span className="mpk-said" role="status" data-tone={said.tone}>
          {said.text}
        </span>
      )}
    </>
  );
}
