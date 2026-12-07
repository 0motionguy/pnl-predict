/**
 * WHAT EACH SIDE OF A MARKET IS DOING RIGHT NOW, as the Predict screens show it beside the price: a chance alone says
 * nothing about what it is a chance of, so a versus shows each trader's P&L and a trader against a coin shows the coin's
 * chart. Stored figures only (form.ts): a trader's from PNL's perps board, a coin's from the Predict worker's
 * Hyperliquid read. Types and pure helpers only, so a client screen can import it.
 */
export type TraderPosition = {
  coin: string;
  side: "long" | "short";
  valueUsd: number | null;
  unrealizedPnl: number | null;
  leverage: number | null;
  entryPx: number | null;
  /** The price at which the venue closes it by force, as Hyperliquid wrote it; the liquidation market's page draws the
   *  distance to it. Absent or null when not read. */
  liquidationPx?: number | null;
  /** Its size in coins (absolute): with `valueUsd`, the mark price it was valued at. */
  size?: number | null;
};

/**
 * How far the price must move, as a fraction of the mark, for a position to be liquidated: positive for a short (the price
 * must rise), negative for a long (it must fall). Null without a mark or a liquidation price. Pure.
 */
export function liquidationGap(p: TraderPosition): number | null {
  const mark = markOf(p);
  const liq = p.liquidationPx ?? null;
  return mark === null || liq === null || !Number.isFinite(liq) || liq <= 0 ? null : liq / mark - 1;
}

/** The mark a position was valued at: its value over its size. Null when either is missing. Pure. */
export function markOf(p: TraderPosition): number | null {
  const size = p.size ?? null;
  return p.valueUsd === null || size === null || size <= 0 ? null : Math.abs(p.valueUsd) / size;
}
export type TraderFill = { coin: string; side: "buy" | "sell"; px: number; sz: number; at: string; closedPnl: number };

export type TraderForm = {
  kind: "trader";
  /** PnL by window as PNL's perps board ranks it (Hyperliquid's account figure, open positions marked). */
  pnl: { "24h": number | null; "7d": number | null; "30d": number | null };
  /** The 24h PnL over the account's value a day ago: the trader's return, the unit a race against a coin is scored in. */
  return24h: number | null;
  accountValue: number | null;
  /** The account's place on PNL's 7-day perps board, or null when it holds none. */
  rank: number | null;
  /** The open book: unrealised PnL and the positions, largest first. */
  unrealizedPnl: number | null;
  positions: TraderPosition[];
  /** The newest fills, newest first (the market page only). */
  fills: TraderFill[];
  /** When the board last measured the account. */
  at: string | null;
};

export type CoinForm = {
  kind: "coin";
  asset: string;
  price: number;
  /** The change since the price a day ago, as a fraction. */
  change24h: number;
  at: string;
  /** Five-minute prices over the last day, oldest first (the market page only). */
  series: [at: number, price: number][];
};

export type SubjectForm = TraderForm | CoinForm;
/** By subject key (`hl:0x…`, `px:BTC`). */
export type FormBySubject = Record<string, SubjectForm>;

/** Return over the account's value before the move: 24h PnL / (value now − 24h PnL). Null when either is missing. Pure. */
export function returnOf(pnl: number | null, accountValue: number | null): number | null {
  // An emptied account has no return to speak of: money taken out is not a loss (say $144k a day ago, $0 now).
  if (pnl === null || accountValue === null || accountValue <= 0) return null;
  const before = accountValue - pnl;
  return before > 0 ? pnl / before : null;
}
