import { methodNotAllowed } from "@/app/api/network/_lib/http";
import { guardV2 } from "@/app/api/v2/_lib/guard";
import { apiError } from "@/lib/errors";
import { predictPartOn } from "@/lib/predict/port/switches";

/**
 * THE DOOR OF PREDICT'S PUBLIC READS: GET /api/v2/predict/{markets,
 * markets/<slug>,index}. Served by the read-only web processes from Postgres alone; nothing here or behind it imports chain
 * code (held by src/app/api/v2/predict/reads.test.ts). In this order: the word `read` (a plain 404 while it is off,
 * as if the route were not here), then the V2 door and the caller's ration. A read changes nothing, so no origin
 * check: a link anyone opens may read it.
 */

const notHere = (): Response => apiError("not_found", "Not found.");

export async function readGate(request: Request, route: string, perMinute: number): Promise<Response | null> {
  if (!(await predictPartOn("read"))) return notHere();
  return guardV2(request, `predict-${route}`, perMinute);
}

/** Any method but GET: 405 while reads are on, the same plain 404 as the read while they are off. */
export async function readWrongMethod(path: string): Promise<Response> {
  return (await predictPartOn("read")) ? methodNotAllowed("GET", `GET ${path}.`) : notHere();
}
