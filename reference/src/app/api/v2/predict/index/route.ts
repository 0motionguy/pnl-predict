import { withApiErrors } from "@/app/api/_lib/with-api-errors";
import { apiError, json } from "@/lib/errors";
import { heldRead } from "@/lib/fomo/held-read";
import { predictIndex } from "@/lib/predict/markets";

import { readGate, readWrongMethod } from "../_lib/reads";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PATH = "/api/v2/predict/index";
/** Boards, a profile, the chart strip and Home each read it once per screen. */
const PER_MINUTE = 60;
/** The same for every viewer: one store read per ten seconds, whatever the number of viewers. */
const HELD_MS = 10_000;

/**
 * GET /api/v2/predict/index: WHICH TRADERS AND INSTRUMENTS HAVE A MARKET, in one read for a whole board. Public.
 *   200 `PredictIndex` `{ readAt, byTrader: { "hl:0x…": [{ id, slug, status, question, closesAt }] }, byInstrument }`:
 *       every market not yet settled, plus those settled in the last seven days. A key that is absent has no market,
 *       so a row shows no Predict key
 *   400 any parameter (the index is one answer for everybody)
 *   404 while Config `predict.on` has no `read` · 403 V2 not opened · 429 past the per-address ration
 * Stored rows only (src/lib/predict/markets.ts).
 */
export const GET = withApiErrors("/api/v2/predict/index", async function GET(request: Request): Promise<Response> {
  const shut = await readGate(request, "index", PER_MINUTE);
  if (shut !== null) return shut;
  if (new URL(request.url).search !== "") return apiError("invalid_request", "The index takes no parameter.");
  return json(await heldRead("predict/index", () => predictIndex(), HELD_MS, HELD_MS));
});

const wrongMethod = () => readWrongMethod(PATH);
export const POST = withApiErrors("/api/v2/predict/index", wrongMethod);
export const PUT = withApiErrors("/api/v2/predict/index", wrongMethod);
export const PATCH = withApiErrors("/api/v2/predict/index", wrongMethod);
export const DELETE = withApiErrors("/api/v2/predict/index", wrongMethod);
export const OPTIONS = withApiErrors("/api/v2/predict/index", wrongMethod);
