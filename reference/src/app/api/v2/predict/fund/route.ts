import { withApiErrors } from "@/app/api/_lib/with-api-errors";
import { readBody } from "@/app/api/network/_lib/http";
import { callerOf } from "@/app/api/v2/_lib/guard";
import { json } from "@/lib/errors";
import { clientIp } from "@/lib/keys";
import { fundRequest } from "@/lib/predict/contract";
import { fundWallet } from "@/lib/predict/fund";

import { networkOf, predictGate, predictRefusal, predictWrongMethod } from "../_lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PATH = "/api/v2/predict/fund";
/** A press, a retry: the lasting rations (one per wallet an hour, five per caller a day) are fund.ts's own. */
const PER_MINUTE = 6;

/**
 * POST /api/v2/predict/fund `{ wallet, walletKind, turnstile }`: Devnet test dollars for a wallet that asks.
 *   200 `{ state: "sent", source: "faucet" | "pnl", amount, signature }`: the engine team's faucet first (1,000 test
 *       dollars), PNL's fund wallet only when the faucet refused (100 test dollars)
 *   200 `{ state: "already_funded", source: null, amount: "0", signature: null }`: the wallet holds enough already
 *   400 human_check_failed · invalid_request    429 rate_limited (one per wallet an hour, five per caller and twenty
 *       per network a day)
 *   503 funding_closed (a ceiling over everybody, or PNL's float ran low) · unanswered (Retry-After; the faucet did
 *       not answer, and its transfer may still land: ask again to read the balance) · switched_off · not_devnet
 *   404 while Config `predict.on` has no `fund` · 403 cross-site or V2 not opened · 429 past the per-minute ration
 * Test dollars only (src/lib/predict/fund.ts). The fund wallet signs one fixed transfer shape; a caller shapes nothing
 * but the receiving wallet's address.
 */
export const POST = withApiErrors("/api/v2/predict/fund", async function POST(request: Request): Promise<Response> {
  const shut = await predictGate(request, { route: "fund", part: "fund", perMinute: PER_MINUTE });
  if (shut !== null) return shut;
  const body = await readBody(request, fundRequest);
  if (!body.ok) return body.response;
  const answer = await fundWallet(body.value, { callerHash: callerOf(request), networkHash: networkOf(request), ip: clientIp(request.headers) });
  return answer.ok ? json(answer.value) : predictRefusal(answer.code);
});

const wrongMethod = predictWrongMethod("fund", PATH);
export const GET = withApiErrors("/api/v2/predict/fund", wrongMethod);
export const PUT = withApiErrors("/api/v2/predict/fund", wrongMethod);
export const PATCH = withApiErrors("/api/v2/predict/fund", wrongMethod);
export const DELETE = withApiErrors("/api/v2/predict/fund", wrongMethod);
export const OPTIONS = withApiErrors("/api/v2/predict/fund", wrongMethod);
