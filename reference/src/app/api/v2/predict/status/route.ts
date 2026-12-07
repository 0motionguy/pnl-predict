import { withApiErrors } from "@/app/api/_lib/with-api-errors";
import { readBody } from "@/app/api/network/_lib/http";
import { burstV2, callerOf } from "@/app/api/v2/_lib/guard";
import { json } from "@/lib/errors";
import { statusRequest } from "@/lib/predict/contract";
import { tradeStatus } from "@/lib/predict/trade";

import { predictGate, predictRefusal, predictWrongMethod } from "../_lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PATH = "/api/v2/predict/status";
const PER_MINUTE = 180;
/** Each watched signature has its own ration per caller, as the swap ticket's (two picks watched at once never
 *  spend each other's polls). */
const STATUS_PER_SIGNATURE = 60;

/**
 * POST /api/v2/predict/status `{ signature }`: where one Predict transaction stands. The ticket polls it (about every
 * two seconds) and resumes it after a reload.
 *   200 `{ state: "pending" | "booked" | "failed", kind, position }`: `booked` = finalized and booked once from the
 *       transaction's own balances (src/lib/predict/book.ts); `failed` = failed on chain, or the chain finalized past
 *       its last valid height without it; anything else is `pending`
 *   400 not_prepared_here (a signature PNL never stored) · invalid_request
 *   404 while Config `predict.on` has no `read` · 403 cross-site or V2 not opened · 429 past the caller's ration or
 *       this signature's own
 * Gated on `read`, not `trade`: a pick sent before `trade` went off can still be followed to its end.
 */
export const POST = withApiErrors("/api/v2/predict/status", async function POST(request: Request): Promise<Response> {
  const shut = await predictGate(request, { route: "status", part: "read", perMinute: PER_MINUTE });
  if (shut !== null) return shut;
  const body = await readBody(request, statusRequest);
  if (!body.ok) return body.response;
  const watch = burstV2(`predict-watch:${callerOf(request)}:${body.value.signature}`, STATUS_PER_SIGNATURE);
  if (watch !== null) return watch;
  const answer = await tradeStatus(body.value);
  return answer.ok ? json(answer.value) : predictRefusal(answer.code);
});

const wrongMethod = predictWrongMethod("read", PATH);
export const GET = withApiErrors("/api/v2/predict/status", wrongMethod);
export const PUT = withApiErrors("/api/v2/predict/status", wrongMethod);
export const PATCH = withApiErrors("/api/v2/predict/status", wrongMethod);
export const DELETE = withApiErrors("/api/v2/predict/status", wrongMethod);
export const OPTIONS = withApiErrors("/api/v2/predict/status", wrongMethod);
