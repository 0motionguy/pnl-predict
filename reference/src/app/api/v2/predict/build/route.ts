import { withApiErrors } from "@/app/api/_lib/with-api-errors";
import { readBody } from "@/app/api/network/_lib/http";
import { callerOf } from "@/app/api/v2/_lib/guard";
import { json } from "@/lib/errors";
import { buildRequest } from "@/lib/predict/contract";
import { buildTrade } from "@/lib/predict/trade";
import { readSession } from "@/lib/user/session";

import { networkOf, predictGate, predictRefusal, predictWrongMethod } from "../_lib/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const PATH = "/api/v2/predict/build";
const PER_MINUTE = 20;

/**
 * POST /api/v2/predict/build: ONE unsigned transaction for the visitor's wallet to sign, and its tag.
 *   `{ action: "buy", market, side, amount, minOut, wallet, walletKind, ref? }`, `{ action: "sell", market, side, amount
 *   (shares), minOut (fewest test dollars), wallet, walletKind }` or `{ action: "claim", market, wallet, walletKind }`.
 *   200 BuildAnswer: the transaction (base64; fee payer = PNL's fund wallet, which pays the network fee, and the rent
 *       of a new outcome account unless the wallet holds that SOL itself; never a sell's rent), the tag, its last valid
 *       block height (about a minute), the quote it carries (buy and sell)
 *   400 market_not_open · amount_too_small · amount_too_large · price_moved (also a minimum more than 5% below the
 *       estimate) · not_enough_funds · not_enough_shares (a sell above the shares held, or by a wallet that never
 *       picked here through PNL) · sell_needs_sol · not_resolved · nothing_to_claim · expired · invalid_request
 *   404 market_not_found    429 pick_limit (the picks PNL pays account rent for, per caller, network, hour, day)
 *   503 picks_paused (claims only, or the fund wallet's SOL at its floor; claims still build) · refused_by_network
 *       (Retry-After) · switched_off (no relay secret or fund wallet here) · not_devnet
 *   404 while Config `predict.on` has no `trade` · 403 cross-site or V2 not opened · 429 past the ration
 * The build is recorded (state `built`, keyed by the message's sha256) before the answer leaves: send refuses bytes
 * it has no build row for. No key is taken and nothing is signed here.
 */
export const POST = withApiErrors("/api/v2/predict/build", async function POST(request: Request): Promise<Response> {
  const shut = await predictGate(request, { route: "build", part: "trade", perMinute: PER_MINUTE });
  if (shut !== null) return shut;
  const body = await readBody(request, buildRequest);
  if (!body.ok) return body.response;
  // A PNL session is never needed here; when the request carries one, the build records whether it is this wallet's
  // (the report counts only such a wallet as an account).
  const sessionWallet = readSession(request)?.wallet ?? null;
  const answer = await buildTrade(body.value, { caller: callerOf(request), network: networkOf(request), sessionWallet });
  return answer.ok ? json(answer.value) : predictRefusal(answer.code);
});

const wrongMethod = predictWrongMethod("trade", PATH);
export const GET = withApiErrors("/api/v2/predict/build", wrongMethod);
export const PUT = withApiErrors("/api/v2/predict/build", wrongMethod);
export const PATCH = withApiErrors("/api/v2/predict/build", wrongMethod);
export const DELETE = withApiErrors("/api/v2/predict/build", wrongMethod);
export const OPTIONS = withApiErrors("/api/v2/predict/build", wrongMethod);
