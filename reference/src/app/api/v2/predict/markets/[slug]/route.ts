import { withApiErrors } from "@/app/api/_lib/with-api-errors";
import { apiError, json } from "@/lib/errors";
import { marketBySlug } from "@/lib/predict/markets";

import { readGate, readWrongMethod } from "../../_lib/reads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PATH = "/api/v2/predict/markets/[slug]";
const PER_MINUTE = 60;
/** A market's slug as the operator writes it: lowercase, digits and dashes (contract.ts `marketId`). */
const SLUG = /^[a-z0-9-]{1,64}$/;

type Context = { params: Promise<{ slug: string }> };

/**
 * GET /api/v2/predict/markets/<slug>: ONE MARKET with every stored reading and its result. Public, read-only.
 *   200 `{ readAt, market: PredictMarketView }`: the frozen rules, the readings (interim ones marked provisional, never
 *       odds), the result once decided, and the resolve transaction once it finalized
 *   404 a slug that is not one, a market that does not exist or is still a draft; and while Config `predict.on` has no
 *       `read` · 403 V2 not opened · 429 past the per-address ration
 * Stored rows only (src/lib/predict/markets.ts), never a node read.
 */
export const GET = withApiErrors("/api/v2/predict/markets/[slug]", async function GET(request: Request, context: Context): Promise<Response> {
  const shut = await readGate(request, "market", PER_MINUTE);
  if (shut !== null) return shut;
  const { slug } = await context.params;
  if (!SLUG.test(slug)) return apiError("not_found", "No such market.");
  const market = await marketBySlug(slug);
  if (market === null) return apiError("not_found", "No such market.");
  return json({ readAt: new Date().toISOString(), market });
});

const wrongMethod = () => readWrongMethod(PATH);
export const POST = withApiErrors("/api/v2/predict/markets/[slug]", wrongMethod);
export const PUT = withApiErrors("/api/v2/predict/markets/[slug]", wrongMethod);
export const PATCH = withApiErrors("/api/v2/predict/markets/[slug]", wrongMethod);
export const DELETE = withApiErrors("/api/v2/predict/markets/[slug]", wrongMethod);
export const OPTIONS = withApiErrors("/api/v2/predict/markets/[slug]", wrongMethod);
