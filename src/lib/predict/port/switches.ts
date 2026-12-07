import "server-only";

import { db } from "@/lib/db";
import { forgetHeldRead, heldRead } from "@/lib/fomo/held-read";
import { log } from "@/lib/observability/log";

/**
 * THE PREDICT SWITCH. One Config row, `predict.on`, whose value is the parts that are on, as
 * words separated by spaces:
 *
 *   read     the public reads answer (markets, a market, the index); off, no screen shows Predict anywhere
 *   worker   the in-process worker moves markets, stores prices, takes readings and sweeps signatures
 *   create   the operator may open (create and seed) a market
 *   fund     the fund call hands test dollars to a wallet that asks (faucet first, PNL's fund wallet second)
 *   trade    quote, build, send and status answer for picks and claims
 *   resolve  the operator may settle a market on its stored evidence
 *   pay      held earnings may be paid (judging week)
 *   rounds   the worker opens the operator's listed 15-minute rounds
 *
 * NO ROW IS EVERYTHING OFF. An unknown word opens nothing and is said once in the log; the words spelled right
 * beside it still count. `trade`, `create`, `resolve`, `rounds` and `pay` COUNT ONLY BESIDE `worker`: a trade or a
 * market the browser lost is booked by the worker's sweep and by nothing else. A claim is a holder's way out, so
 * `trade` without `worker` still lets a claim be built (status then books it when the worker is back).
 *
 * The row is written by an operator, never by code or a release ("a code change never turns a money switch on or
 * off"). It is the second lock: the process must also carry PNL_PREDICT_ENABLED=1 and the Devnet chain (port/env.ts).
 * Read at most every 10 seconds; a failed read is everything off and is never held.
 */
export const PREDICT_SWITCH_KEY = "predict.on";

export const PREDICT_PARTS = ["read", "worker", "create", "fund", "trade", "resolve", "pay", "rounds"] as const;
export type PredictPart = (typeof PREDICT_PARTS)[number];

const NEEDS_WORKER = ["create", "resolve", "pay", "rounds"] as const;
const SLOT = "predict/switch";
const HELD_MS = 10_000;
const NONE: ReadonlySet<PredictPart> = new Set();

export interface ParsedSwitch {
  on: ReadonlySet<PredictPart>;
  unknown: boolean;
  /** Parts dropped for want of `worker` (`trade` keeps claims only, see above). */
  unbooked: boolean;
  /** `trade` is on but picks are not (no `worker`): only claims may be built. */
  claimsOnly: boolean;
}

export function parsePredictSwitch(value: string | null | undefined): ParsedSwitch {
  if (value === null || value === undefined) return { on: NONE, unknown: false, unbooked: false, claimsOnly: false };
  const words = value.trim().split(/\s+/).filter(Boolean);
  const known = words.filter((word): word is PredictPart => (PREDICT_PARTS as readonly string[]).includes(word));
  const on = new Set(known);
  const hasWorker = on.has("worker");
  const dropped = hasWorker ? [] : NEEDS_WORKER.filter((part) => on.delete(part));
  const claimsOnly = on.has("trade") && !hasWorker;
  return { on, unknown: known.length !== words.length, unbooked: dropped.length > 0 || claimsOnly, claimsOnly };
}

const said = globalThis as unknown as { __pnlPredictSwitchSaid?: string };

/** The switch as it stands now. Never throws. */
export function readPredictSwitch(): Promise<ParsedSwitch> {
  return heldRead(
    SLOT,
    async () => {
      const value = (await db().config.findUnique({ where: { key: PREDICT_SWITCH_KEY }, select: { value: true } }))?.value ?? null;
      const parsed = parsePredictSwitch(value);
      const state = `${[...parsed.on].sort().join(" ") || "off"}${parsed.unknown ? " (an unknown word was ignored)" : ""}${parsed.unbooked ? " (parts that need worker were ignored)" : ""}`;
      if (said.__pnlPredictSwitchSaid !== state) log(parsed.unknown || parsed.unbooked ? "warn" : "info", "predict.switch", { event: "switch_read", state });
      said.__pnlPredictSwitchSaid = state;
      return parsed;
    },
    HELD_MS,
    HELD_MS,
  ).catch((): ParsedSwitch => ({ on: NONE, unknown: false, unbooked: false, claimsOnly: false }));
}

export const predictPartOn = async (part: PredictPart): Promise<boolean> => (await readPredictSwitch()).on.has(part);

/** Tests only: the next read goes to the store. */
export function forgetPredictSwitch(): void {
  forgetHeldRead(SLOT);
}
