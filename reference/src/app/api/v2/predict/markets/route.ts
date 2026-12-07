import { withApiErrors } from "@/app/api/_lib/with-api-errors";
import { apiError, json } from "@/lib/errors";
import { heldRead } from "@/lib/fomo/held-read";
import { PREDICT_CATEGORY_IDS, type PredictCategory, type PredictStatusFilter } from "@/lib/predict/contract";
import { listMarkets } from "@/lib/predict/markets";

import { readGate, readWrongMethod } from "../_lib/reads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PATH = "/api/v2/predict/markets";
const PER_MINUTE = 60;
/** The list is the same for every viewer: one store read per category and group per ten seconds, whatever the
 *  number of viewers. Eight categories (none included) by four groups: 32 held answers at most. */
const HELD_MS = 10_000;
const FILTERS: readonly PredictStatusFilter[] = ["active", "closed", "resolved"];

/**
 * GET /api/v2/predict/markets[?category=<id>][&filter=active|closed|resolved]: THE HUB'S LIST. Public, read-only.
 *   200 `{ readAt, markets: PredictMarketView[] }` (src/lib/predict/contract.ts), newest close first, at most 100;
 *       a draft is never listed. A category with no market answers an empty list: the hub says "no active market"
 *   400 a category or a filter that is not one, or any other parameter
 *   404 while Config `predict.on` has no `read` · 403 V2 not opened · 429 past the per-address ration
 * Stored rows only (src/lib/predict/markets.ts): the price carries its own read time; never a node read.
 */
export const GET = withApiErrors("/api/v2/predict/markets", async function GET(request: Request): Promise<Response> {
  const shut = await readGate(request, "markets", PER_MINUTE);
  if (shut !== null) return shut;
  const query = new URL(request.url).searchParams;
  const category = query.get("category");
  const filter = query.get("filter");
  const others = [...query.keys()].filter((key) => key !== "category" && key !== "filter");
  if (
    others.length > 0 ||
    query.getAll("category").length > 1 ||
    query.getAll("filter").length > 1 ||
    (category !== null && !(PREDICT_CATEGORY_IDS as readonly string[]).includes(category)) ||
    (filter !== null && !(FILTERS as readonly string[]).includes(filter))
  ) {
    return apiError("invalid_request", `Name at most one category (${PREDICT_CATEGORY_IDS.join(", ")}) and one filter (active, closed or resolved).`);
  }
  const input = { ...(category !== null ? { category: category as PredictCategory } : {}), ...(filter !== null ? { filter: filter as PredictStatusFilter } : {}) };
  const answer = await heldRead(
    `predict/markets:${category ?? "all"}:${filter ?? "all"}`,
    async () => ({ readAt: new Date().toISOString(), markets: await listMarkets(input) }),
    HELD_MS,
    HELD_MS,
  );
  return json(answer);
});

const wrongMethod = () => readWrongMethod(PATH);
export const POST = withApiErrors("/api/v2/predict/markets", wrongMethod);
export const PUT = withApiErrors("/api/v2/predict/markets", wrongMethod);
export const PATCH = withApiErrors("/api/v2/predict/markets", wrongMethod);
export const DELETE = withApiErrors("/api/v2/predict/markets", wrongMethod);
export const OPTIONS = withApiErrors("/api/v2/predict/markets", wrongMethod);
