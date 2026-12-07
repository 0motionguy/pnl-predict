import "server-only";

import { db } from "@/lib/db";
import { PERPS_SOURCES, rankedFigures, readPerpsBlock } from "@/lib/perps/block";
import type { PredictMarketView } from "@/lib/predict/contract";
import { readStoredCoins } from "@/lib/predict/coins";
import { returnOf, type FormBySubject, type TraderForm } from "@/lib/predict/form-view";

/**
 * Each subject's FORM for the Predict screens (form-view.ts): one statement over PNL's perps board rows for the traders,
 * one Config row for the coins. Stored data only; never an upstream call, and never marks an account as looked at for
 * the perps board's reader (a hub of twenty markets would raise its reads for every face on it). `fills`: also each trader's newest
 * stored fills, for one market's page.
 */
export async function readPredictForm(markets: readonly PredictMarketView[], options: { fills?: boolean } = {}): Promise<FormBySubject> {
  const traders = new Map<string, string>();
  let coins = false;
  for (const market of markets) {
    for (const subject of market.subjects) {
      if (subject.kind === "trader" && subject.key.startsWith("hl:")) traders.set(subject.key.slice(3).toLowerCase(), subject.key);
      if (subject.kind === "asset") coins = true;
    }
  }
  const out: FormBySubject = {};
  const [rows, stored] = await Promise.all([
    traders.size === 0
      ? Promise.resolve([])
      : db().trackedTrader.findMany({
          where: { source: { in: [...PERPS_SOURCES] }, sourceActorId: { in: [...traders.keys()] } },
          select: { sourceActorId: true, rank: true, profile: true, snapshotAt: true },
          orderBy: { snapshotAt: "desc" },
        }),
    coins ? readStoredCoins() : Promise.resolve(null),
  ]);
  for (const row of rows) {
    const key = row.sourceActorId === null ? undefined : traders.get(row.sourceActorId.toLowerCase());
    if (key === undefined || out[key] !== undefined) continue;
    const block = readPerpsBlock(row.profile);
    if (block === null) continue;
    const net = rankedFigures(block).net;
    const accountValue = block.account?.accountValue ?? null;
    const positions = [...(block.open?.positions ?? [])]
      .sort((a, b) => Math.abs(b.valueUsd ?? 0) - Math.abs(a.valueUsd ?? 0))
      .slice(0, 6)
      .map((p) => ({
        coin: p.coin,
        side: p.side,
        valueUsd: p.valueUsd,
        unrealizedPnl: p.unrealizedPnl,
        leverage: p.leverage,
        entryPx: p.entryPx,
        liquidationPx: p.liquidationPx ?? null,
        size: Number.isFinite(p.size) ? Math.abs(p.size) : null,
      }));
    const form: TraderForm = {
      kind: "trader",
      pnl: { "24h": net["24h"] ?? null, "7d": net["7d"] ?? null, "30d": net["30d"] ?? null },
      return24h: returnOf(net["24h"] ?? null, accountValue),
      accountValue,
      rank: row.rank !== null && row.rank > 0 ? row.rank : null,
      unrealizedPnl: block.open?.unrealizedPnl ?? null,
      positions,
      fills:
        options.fills === true
          ? [...(block.recent ?? [])]
              .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
              .slice(0, 8)
              .map((f) => ({ coin: f.coin, side: f.side, px: f.px, sz: f.sz, at: f.at, closedPnl: f.closedPnl }))
          : [],
      at: block.measuredAt,
    };
    out[key] = form;
  }
  if (stored !== null) {
    for (const coin of Object.values(stored.coins)) {
      if (coin === undefined) continue;
      out[`px:${coin.asset}`] = { kind: "coin", asset: coin.asset, price: coin.price, change24h: coin.price / coin.prevDay - 1, at: coin.at, series: options.fills === true ? coin.series : [] };
    }
  }
  return out;
}
