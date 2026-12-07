import { methodNotAllowed } from "@/app/api/network/_lib/http";
import { guardV2 } from "@/app/api/v2/_lib/guard";
import { apiError, type ApiErrorCode } from "@/lib/errors";
import { clientIp, hashIp, networkBucket } from "@/lib/keys";
import { PREDICT_ERRORS, type PredictErrorCode } from "@/lib/predict/contract";
import { predictPartOn, type PredictPart } from "@/lib/predict/port/switches";
import { sameOriginRequest } from "@/lib/user/session";

/**
 * THE DOOR OF EVERY PREDICT TRADE CALL: POST /api/v2/predict/*. No
 * sign-in, any wallet (demo or own), the swap relay's shape. In this order, before a body is read:
 *
 *   1. the switch: Config `predict.on` without this call's word is a plain 404, as if the route were not here;
 *   2. the origin: a call another site's page makes from a visitor's browser is refused (403);
 *   3. the V2 door and the caller's ration per minute (guardV2: 403 V2 not opened, 429 past the ration).
 *
 * The Devnet wall comes after, inside every money function (src/lib/predict/wall.ts). All POST: the app's router sends
 * a GET under /api/v2 to the read-only web processes, which hold no keys.
 *
 * Every refusal carries the app's error code and, in `error.predict`, the stable Predict code the ticket words
 * (contract.ts PREDICT_ERRORS).
 */

const HOUSE: Record<PredictErrorCode, { code: ApiErrorCode; retryAfter?: number }> = {
  switched_off: { code: "capability_unavailable" },
  cross_site: { code: "permission_denied" },
  rate_limited: { code: "rate_limit_exceeded", retryAfter: 10 },
  invalid_request: { code: "invalid_request" },
  not_devnet: { code: "capability_unavailable" },
  market_not_found: { code: "not_found" },
  market_not_open: { code: "invalid_request" },
  amount_too_small: { code: "invalid_request" },
  amount_too_large: { code: "invalid_request" },
  not_enough_funds: { code: "invalid_request" },
  price_moved: { code: "invalid_request" },
  expired: { code: "invalid_request" },
  not_prepared_here: { code: "invalid_request" },
  wrong_wallet: { code: "invalid_request" },
  not_signed: { code: "invalid_request" },
  refused_by_network: { code: "service_unavailable", retryAfter: 3 },
  unanswered: { code: "service_unavailable", retryAfter: 3 },
  already_funded: { code: "invalid_request" },
  funding_closed: { code: "capability_unavailable" },
  human_check_failed: { code: "invalid_request" },
  nothing_to_claim: { code: "invalid_request" },
  not_resolved: { code: "invalid_request" },
  pick_limit: { code: "quota_exceeded" },
  picks_paused: { code: "capability_unavailable" },
  in_flight: { code: "rate_limit_exceeded", retryAfter: 5 },
  check_needed: { code: "permission_denied" },
  claim_needs_sol: { code: "invalid_request" },
  not_enough_shares: { code: "invalid_request" },
  sell_needs_sol: { code: "invalid_request" },
};

/** The caller's network (an IPv6 /48 or an IPv4 /24), hashed: the looser bucket beside `callerOf`'s /64. */
export const networkOf = (request: Pick<Request, "headers">): string => hashIp(networkBucket(clientIp(request.headers))) ?? "unidentified";

export function predictRefusal(code: PredictErrorCode): Response {
  const house = HOUSE[code];
  return apiError(house.code, PREDICT_ERRORS[code], { meta: { predict: code }, ...(house.retryAfter !== undefined ? { retryAfter: house.retryAfter } : {}) });
}

const notHere = (): Response => apiError("not_found", "Not found.");

export async function predictGate(request: Request, input: { route: string; part: PredictPart; perMinute: number }): Promise<Response | null> {
  if (!(await predictPartOn(input.part))) return notHere();
  if (!sameOriginRequest(request)) return predictRefusal("cross_site");
  return guardV2(request, `predict-${input.route}`, input.perMinute);
}

/** Any other method: 405 while the call's word is on, the same plain 404 as the call itself while it is off (the
 *  framework's own 405 would say the route is here while its switch is off). */
export function predictWrongMethod(part: PredictPart, path: string): () => Promise<Response> {
  return async () => ((await predictPartOn(part)) ? methodNotAllowed("POST", `POST to ${path}.`) : notHere());
}
