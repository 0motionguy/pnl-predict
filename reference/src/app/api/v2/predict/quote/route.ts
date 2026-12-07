import { withApiErrors } from "@/app/api/_lib/with-api-errors";
import { readBody } from "@/app/api/network/_lib/http";
import { json } from "@/lib/errors";
import { quoteRequest } from "@/lib/predict/contract";
import { quoteTrade } from "@/lib/predict/trade";

import { predictGate, predictRefusal, predictWrongMethod } from "../_lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PATH = "/api/v2/predict/quote";
const PER_MINUTE = 60;

/**
 * POST /api/v2/predict/quote `{ market, side, amount, action? }`: the engine's price NOW for one pick or one sell.
 *   `action` "buy" (the default): `amount` is micro test dollars in.
 *   200 PredictQuote (contract.ts, action "buy"): tokens out, the 2% fee, price before and after, the picked side's
 *       impact, the minimum out the build will carry, the most the pick can lose, the network fee PNL pays, until when
 *       it holds
 *   `action` "sell": `amount` is micro SHARES of `side` back to the market.
 *   200 PredictSellQuote (action "sell"): dollars out after the 2%, the fee, the sold side's price before and after and
 *       its impact, the fewest dollars the build will carry, the network fee PNL pays, until when it holds
 *   400 market_not_open · amount_too_small · amount_too_large · invalid_request    404 market_not_found
 *   503 refused_by_network (no Devnet node answered; Retry-After) · switched_off · not_devnet
 *   404 while Config `predict.on` has no `trade` · 403 cross-site or V2 not opened · 429 past the ration
 * One market read is shared for a few seconds (src/lib/predict/trade.ts): a ticket's presses never become one node
 * read each. Nothing is signed or stored.
 */
export const POST = withApiErrors("/api/v2/predict/quote", async function POST(request: Request): Promise<Response> {
  const shut = await predictGate(request, { route: "quote", part: "trade", perMinute: PER_MINUTE });
  if (shut !== null) return shut;
  const body = await readBody(request, quoteRequest);
  if (!body.ok) return body.response;
  const answer = await quoteTrade(body.value);
  return answer.ok ? json(answer.value) : predictRefusal(answer.code);
});

const wrongMethod = predictWrongMethod("trade", PATH);
export const GET = withApiErrors("/api/v2/predict/quote", wrongMethod);
export const PUT = withApiErrors("/api/v2/predict/quote", wrongMethod);
export const PATCH = withApiErrors("/api/v2/predict/quote", wrongMethod);
export const DELETE = withApiErrors("/api/v2/predict/quote", wrongMethod);
export const OPTIONS = withApiErrors("/api/v2/predict/quote", wrongMethod);
