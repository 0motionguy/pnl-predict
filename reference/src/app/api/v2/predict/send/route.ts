import { withApiErrors } from "@/app/api/_lib/with-api-errors";
import { readBody } from "@/app/api/network/_lib/http";
import { json } from "@/lib/errors";
import { sendRequest } from "@/lib/predict/contract";
import { sendTrade } from "@/lib/predict/send";

import { predictGate, predictRefusal, predictWrongMethod } from "../_lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PATH = "/api/v2/predict/send";
const PER_MINUTE = 10;

/**
 * POST /api/v2/predict/send `{ transaction, tag }`: the visitor's signed bytes, sent by PNL.
 *   200 `{ signature, state: "pending" }` once the fund wallet's signature (the transaction's id) is stored, whatever
 *       the node said: only a finalized read decides (status). A double press or a resumed ticket gets the same id
 *   400 not_prepared_here (bytes this server did not build and tag, or no build row) · wrong_wallet · not_signed ·
 *       invalid_request
 *   503 refused_by_network (no Devnet node before anything left; Retry-After) · switched_off · not_devnet
 *   404 while Config `predict.on` has no `trade` · 403 cross-site or V2 not opened · 429 past the ration
 * The fund wallet signs only after src/lib/predict/relay.ts checked the tag, the fee payer, every instruction's
 * program and the visitor's signature (src/lib/predict/send.ts).
 */
export const POST = withApiErrors("/api/v2/predict/send", async function POST(request: Request): Promise<Response> {
  const shut = await predictGate(request, { route: "send", part: "trade", perMinute: PER_MINUTE });
  if (shut !== null) return shut;
  const body = await readBody(request, sendRequest);
  if (!body.ok) return body.response;
  const answer = await sendTrade(body.value);
  return answer.ok ? json({ signature: answer.signature, state: answer.state }) : predictRefusal(answer.code);
});

const wrongMethod = predictWrongMethod("trade", PATH);
export const GET = withApiErrors("/api/v2/predict/send", wrongMethod);
export const PUT = withApiErrors("/api/v2/predict/send", wrongMethod);
export const PATCH = withApiErrors("/api/v2/predict/send", wrongMethod);
export const DELETE = withApiErrors("/api/v2/predict/send", wrongMethod);
export const OPTIONS = withApiErrors("/api/v2/predict/send", wrongMethod);
