/**
 * SHIM for the app's perps board record (form.ts reads it). The app's perps board stores each tracked account's last
 * measurement as a block under `TrackedTrader.profile.directory.perps`; Predict shows a trader's form beside a market
 * from it. This file keeps the parts form.ts reads, as the app reads them: the board's two sources, the account
 * figures, the open positions, the newest fills, the measurement's time, and the figure a row is ranked by. The app's
 * module also reads venues, drawdowns, research flags and costs, which Predict never shows; they are left out.
 *
 * A stored block is read back defensively: a field that does not read is absent or null, never a zero.
 */

/** The perps board's two divisions, as `TrackedTrader.source` holds them. */
export const PERPS_SOURCES = ["perps", "perps-ultra"] as const;

export type PerpsWindow = "24h" | "7d" | "30d";
const PERPS_WINDOWS: readonly PerpsWindow[] = ["24h", "7d", "30d"];

export type PerpsProtocol = "hl" | "jup" | "pt" | "yolo" | "bp" | "rx";
const PROTOCOLS: ReadonlySet<string> = new Set(["hl", "jup", "pt", "yolo", "bp", "rx"]);

/** One open position as the board stored it (Hyperliquid's own figures). */
export type PerpsOpenPosition = {
  coin: string;
  side: "long" | "short";
  /** Absolute, in units of the market's asset. */
  size: number;
  entryPx: number | null;
  /** USD notional at the snapshot (|size| x the mark). */
  valueUsd: number | null;
  unrealizedPnl: number | null;
  leverage: number | null;
  liquidationPx: number | null;
};

export type PerpsOpen = { unrealizedPnl: number | null; positions: PerpsOpenPosition[] };

/** The venue's own account figures, PnL with open positions marked (Hyperliquid's `portfolio` perps series). */
export type PerpsAccount = {
  pnl: Record<"day" | "week" | "month" | "allTime", number | null>;
  volume: Record<"day" | "week" | "month" | "allTime", number | null>;
  accountValue: number | null;
};

/** One fill as the board kept it: the venue's own words and figures, its own clock. */
export type PerpsFill = { coin: string; side: "buy" | "sell"; px: number; sz: number; at: string; dir: string; closedPnl: number };
const PERPS_RECENT_FILLS = 20;

export type PerpsBlock = {
  protocol: PerpsProtocol;
  wallet: string;
  /** Realised net PnL per window from the board's own fills measurement; null before the first one. */
  figures: Record<PerpsWindow, { net: number | null }> | null;
  open: PerpsOpen | null;
  account: PerpsAccount | null;
  /** Which read wrote `account`. A `leaderboard` account (an older read, a different measure) is never ranked. */
  accountFrom?: "portfolio" | "leaderboard" | "bullpen" | "risex" | null;
  /** When the board last measured the account. */
  measuredAt: string | null;
  /** The newest fills, newest first, at most twenty. */
  recent?: PerpsFill[] | null;
};

const obj = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {});
const str = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

/** A stored block, read back. Null when it names no known protocol or no wallet. */
export function readPerpsBlock(profile: unknown): PerpsBlock | null {
  const block = obj(obj(obj(profile).directory).perps);
  const protocol = str(block.protocol);
  const wallet = str(block.wallet);
  if (protocol === null || !PROTOCOLS.has(protocol) || wallet === null) return null;
  const figures = obj(block.figures);
  const nets = PERPS_WINDOWS.map((window) => (Object.keys(obj(figures[window])).length === 0 ? null : num(obj(figures[window]).net)));
  const open = obj(block.open);
  const account = obj(block.account);
  return {
    protocol: protocol as PerpsProtocol,
    wallet,
    figures: nets.every((one) => one !== null) ? (Object.fromEntries(PERPS_WINDOWS.map((window, i) => [window, { net: nets[i]! }])) as PerpsBlock["figures"]) : null,
    open: Array.isArray(open.positions) ? { unrealizedPnl: num(open.unrealizedPnl), positions: open.positions as PerpsOpenPosition[] } : null,
    account: Object.keys(account).length === 0 ? null : (account as PerpsAccount),
    ...(block.accountFrom === "portfolio" || block.accountFrom === "leaderboard" || block.accountFrom === "bullpen" || block.accountFrom === "risex" ? { accountFrom: block.accountFrom } : {}),
    measuredAt: str(block.measuredAt),
    ...(Array.isArray(block.recent)
      ? {
          recent: block.recent.slice(0, PERPS_RECENT_FILLS).flatMap((raw): PerpsFill[] => {
            const f = obj(raw);
            const coin = str(f.coin), at = str(f.at), dir = str(f.dir), px = num(f.px), sz = num(f.sz), closedPnl = num(f.closedPnl);
            return coin === null || at === null || dir === null || px === null || sz === null || closedPnl === null || (f.side !== "buy" && f.side !== "sell")
              ? []
              : [{ coin, side: f.side, px, sz, at, dir, closedPnl }];
          }),
        }
      : {}),
  };
}

const ACCOUNT_WINDOW: Readonly<Record<PerpsWindow, "day" | "week" | "month">> = { "24h": "day", "7d": "week", "30d": "month" };

/**
 * The figure a row is ranked by, per window. A Hyperliquid account (and the two other venues that publish an account
 * figure) ranks by the venue's own account PnL, open positions marked; any other account by its realised net.
 */
export function rankedFigures(block: Pick<PerpsBlock, "protocol" | "account" | "figures"> & Partial<Pick<PerpsBlock, "accountFrom">>): { net: Record<PerpsWindow, number | null> } {
  const window = (pick: (window: PerpsWindow) => number | null) => Object.fromEntries(PERPS_WINDOWS.map((one) => [one, pick(one)])) as Record<PerpsWindow, number | null>;
  if (block.protocol === "hl" || block.protocol === "bp" || block.protocol === "rx") {
    const account = block.accountFrom === "leaderboard" ? null : block.account;
    return { net: window((one) => num(account?.pnl?.[ACCOUNT_WINDOW[one]])) };
  }
  return { net: window((one) => num(block.figures?.[one]?.net)) };
}
