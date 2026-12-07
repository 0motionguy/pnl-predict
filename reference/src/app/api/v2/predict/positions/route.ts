import { withApiErrors } from "@/app/api/_lib/with-api-errors";
import { readBody } from "@/app/api/network/_lib/http";
import { json } from "@/lib/errors";
import { positionsRequest } from "@/lib/predict/contract";
import { positionsOf } from "@/lib/predict/trade";

import { predictGate, predictRefusal, predictWrongMethod } from "../_lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PATH = "/api/v2/predict/positions";
const PER_MINUTE = 30;

/**
 * POST /api/v2/predict/positions `{ wallet }`: one wallet's Predict positions, test funds.
 *   200 `{ positions: [{ market, slug, question, side, tokens, cost, status: open | claimable | claimed | lost,
 *       claimable }] }`: booked trades, with the tokens held read from the chain in one request (they also show a trade
 *       made straight through the engine); without a node answer the booked figures stand
 *   400 invalid_request
 *   404 while Config `predict.on` has no `read` · 403 cross-site or V2 not opened · 429 past the ration
 */
export const POST = withApiErrors("/api/v2/predict/positions", async function POST(request: Request): Promise<Response> {
  const shut = await predictGate(request, { route: "positions", part: "read", perMinute: PER_MINUTE });
  if (shut !== null) return shut;
  const body = await readBody(request, positionsRequest);
  if (!body.ok) return body.response;
  const answer = await positionsOf(body.value);
  return answer.ok ? json(answer.value) : predictRefusal(answer.code);
});

const wrongMethod = predictWrongMethod("read", PATH);
export const GET = withApiErrors("/api/v2/predict/positions", wrongMethod);
export const PUT = withApiErrors("/api/v2/predict/positions", wrongMethod);
export const PATCH = withApiErrors("/api/v2/predict/positions", wrongMethod);
export const DELETE = withApiErrors("/api/v2/predict/positions", wrongMethod);
export const OPTIONS = withApiErrors("/api/v2/predict/positions", wrongMethod);
