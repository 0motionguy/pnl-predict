import { beforeEach, describe, expect, it, vi } from "vitest";

import { hashIp } from "@/lib/keys";

/**
 * THE PREDICT TRADE CALLS AT THEIR DOOR, in one table: the switch
 * first (a plain 404 while the call's word is off, before anything else is consulted), then the origin (a page on
 * another site is refused), then the V2 door and the caller's ration, then a strict body, then the action. Each
 * refusal carries the app's error code and, in `error.predict`, the Predict code the ticket words.
 */
vi.mock("server-only", () => ({}));
const seam = vi.hoisted(() => ({
  predictPartOn: vi.fn(),
  sameOriginRequest: vi.fn(),
  guardV2: vi.fn(),
  burstV2: vi.fn(),
  callerOf: vi.fn(),
  quoteTrade: vi.fn(),
  buildTrade: vi.fn(),
  tradeStatus: vi.fn(),
  positionsOf: vi.fn(),
  sendTrade: vi.fn(),
  fundWallet: vi.fn(),
}));
vi.mock("@/lib/predict/port/switches", () => ({ predictPartOn: seam.predictPartOn }));
// The build reads an optional PNL session only to record `signedIn` (no session here: a visitor with none).
vi.mock("@/lib/user/session", () => ({ sameOriginRequest: seam.sameOriginRequest, readSession: () => null }));
vi.mock("@/app/api/v2/_lib/guard", () => ({ guardV2: seam.guardV2, burstV2: seam.burstV2, callerOf: seam.callerOf }));
vi.mock("@/lib/predict/trade", () => ({ quoteTrade: seam.quoteTrade, buildTrade: seam.buildTrade, tradeStatus: seam.tradeStatus, positionsOf: seam.positionsOf }));
vi.mock("@/lib/predict/send", () => ({ sendTrade: seam.sendTrade }));
vi.mock("@/lib/predict/fund", () => ({ fundWallet: seam.fundWallet }));

const WALLET = "4viEDzSvTfwBFnozHXVi4kUv65XFNrmUnYQbdseGtoE9";
const SIGNATURE = "5".repeat(88);
const TAG = "a".repeat(43);

type Route = { POST: (r: Request) => Promise<Response>; GET: (r: Request) => Promise<Response>; PUT: (r: Request) => Promise<Response>; PATCH: (r: Request) => Promise<Response>; DELETE: (r: Request) => Promise<Response>; OPTIONS: (r: Request) => Promise<Response> };
interface Call {
  name: string;
  route: Route;
  word: "fund" | "trade" | "read";
  perMinute: number;
  body: Record<string, unknown>;
  action: () => ReturnType<typeof vi.fn>;
}

const CALLS: Call[] = [
  { name: "fund", route: (await import("./fund/route")) as unknown as Route, word: "fund", perMinute: 6, body: { wallet: WALLET, walletKind: "demo", turnstile: "token" }, action: () => seam.fundWallet },
  { name: "quote", route: (await import("./quote/route")) as unknown as Route, word: "trade", perMinute: 60, body: { market: "m1", side: "no", amount: "5000000" }, action: () => seam.quoteTrade },
  { name: "build", route: (await import("./build/route")) as unknown as Route, word: "trade", perMinute: 20, body: { action: "buy", market: "m1", side: "yes", amount: "5000000", minOut: "4000000", wallet: WALLET, walletKind: "own" }, action: () => seam.buildTrade },
  { name: "send", route: (await import("./send/route")) as unknown as Route, word: "trade", perMinute: 10, body: { transaction: "AQID", tag: TAG }, action: () => seam.sendTrade },
  { name: "status", route: (await import("./status/route")) as unknown as Route, word: "read", perMinute: 180, body: { signature: SIGNATURE }, action: () => seam.tradeStatus },
  { name: "positions", route: (await import("./positions/route")) as unknown as Route, word: "read", perMinute: 30, body: { wallet: WALLET }, action: () => seam.positionsOf },
];

const post = (call: Call, body: unknown = call.body, headers: Record<string, string> = {}) =>
  new Request(`http://localhost/api/v2/predict/${call.name}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });
const errorOf = async (response: Response) => ((await response.json()) as { error: { code: string; predict?: string } }).error;
const actions = () => CALLS.map((call) => call.action().mock.calls.length);

beforeEach(() => {
  vi.resetAllMocks();
  seam.predictPartOn.mockResolvedValue(true);
  seam.sameOriginRequest.mockImplementation((request: Request) => request.headers.get("sec-fetch-site") !== "cross-site");
  seam.guardV2.mockReturnValue(null);
  seam.burstV2.mockReturnValue(null);
  seam.callerOf.mockReturnValue("caller-hash");
  seam.fundWallet.mockResolvedValue({ ok: true, value: { state: "sent", source: "faucet", amount: "1000000000", signature: SIGNATURE } });
  seam.quoteTrade.mockResolvedValue({ ok: true, value: { side: "no", amountIn: "5000000" } });
  seam.buildTrade.mockResolvedValue({ ok: true, value: { transaction: "AQID", tag: TAG, lastValidBlockHeight: 5000, quote: null } });
  seam.sendTrade.mockResolvedValue({ ok: true, signature: SIGNATURE, state: "pending", tradeId: "t1", wallet: WALLET });
  seam.tradeStatus.mockResolvedValue({ ok: true, value: { state: "pending", kind: "buy", position: null } });
  seam.positionsOf.mockResolvedValue({ ok: true, value: { positions: [] } });
});

describe("the Predict trade calls", () => {
  it("are absent while their word is off: a plain 404 before the origin, the door, the body or the action", async () => {
    seam.predictPartOn.mockResolvedValue(false);
    for (const call of CALLS) {
      const response = await call.route.POST(post(call, "not json", { "sec-fetch-site": "cross-site" }));
      const plain = response.clone();
      expect([call.name, response.status, (await errorOf(response)).code]).toEqual([call.name, 404, "not_found"]);
      expect(await plain.text(), `${call.name} names itself while off`).not.toMatch(/predict|devnet|wallet/i);
    }
    expect(seam.predictPartOn.mock.calls.map(([word]) => word)).toEqual(CALLS.map((call) => call.word));
    expect([seam.sameOriginRequest.mock.calls.length, seam.guardV2.mock.calls.length, ...actions()]).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
  });

  it("each asks for its own word only: fund for fund, trade for quote, build and send, read for status and positions", async () => {
    for (const call of CALLS) {
      seam.predictPartOn.mockReset();
      seam.predictPartOn.mockImplementation(async (word: string) => word !== call.word);
      expect([call.name, (await call.route.POST(post(call))).status]).toEqual([call.name, 404]);
    }
    expect(actions()).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("refuse a call another site's page makes (403, predict code cross_site) before the door or the body", async () => {
    for (const call of CALLS) {
      const response = await call.route.POST(post(call, "not json", { "sec-fetch-site": "cross-site" }));
      expect([call.name, response.status, await errorOf(response)]).toMatchObject([call.name, 403, { code: "permission_denied", predict: "cross_site" }]);
    }
    expect([seam.guardV2.mock.calls.length, ...actions()]).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it("pass the V2 door with their own route name and ration, and answer its refusal as it is with nothing behind it", async () => {
    seam.guardV2.mockReturnValue(new Response("{}", { status: 429 }));
    for (const call of CALLS) expect([call.name, (await call.route.POST(post(call))).status]).toEqual([call.name, 429]);
    expect(seam.guardV2.mock.calls.map(([, route, perMinute]) => [route, perMinute])).toEqual(CALLS.map((call) => [`predict-${call.name}`, call.perMinute]));
    expect(actions()).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("take a strict body: malformed JSON, a missing field or one field more is a 400 before the action", async () => {
    for (const call of CALLS) {
      const [first] = Object.keys(call.body);
      const missing = Object.fromEntries(Object.entries(call.body).filter(([key]) => key !== first));
      for (const body of ["{", missing, { ...call.body, wallet_override: WALLET }, { ...call.body, [first!]: "../x" }]) {
        const response = await call.route.POST(post(call, body));
        expect([call.name, response.status, (await errorOf(response)).code]).toEqual([call.name, 400, "invalid_request"]);
      }
    }
    expect(actions()).toEqual([0, 0, 0, 0, 0, 0]);
  });

  it("hand the parsed body to their action and answer what it returns", async () => {
    for (const call of CALLS) {
      const response = await call.route.POST(post(call, call.body, { "cf-connecting-ip": "198.51.100.7" }));
      expect([call.name, response.status]).toEqual([call.name, 200]);
      expect(call.action().mock.calls[0]![0], `${call.name} passed the body`).toEqual(call.body);
    }
    // fund and build are told which caller and which network asked (their lasting rations count both), never by the
    // body: the network is the address's /24 (or /48), hashed; fund also hands the address to the human check.
    const network = hashIp("198.51.100.0/24");
    expect(seam.fundWallet.mock.calls[0]![1]).toEqual({ callerHash: "caller-hash", networkHash: network, ip: "198.51.100.7" });
    expect(seam.buildTrade.mock.calls[0]![1]).toEqual({ caller: "caller-hash", network, sessionWallet: null });
  });

  it("take a sell: the quote with action sell and the build of shares at the fewest dollars reach their action as sent; a sell with a referral code does not", async () => {
    const quote = CALLS.find((call) => call.name === "quote")!;
    const build = CALLS.find((call) => call.name === "build")!;
    const sellQuote = { market: "m1", side: "no", amount: "31000000", action: "sell" };
    const sellBuild = { action: "sell", market: "m1", side: "no", amount: "31000000", minOut: "5999400", wallet: WALLET, walletKind: "demo" };
    expect((await quote.route.POST(post(quote, sellQuote))).status).toBe(200);
    expect((await build.route.POST(post(build, sellBuild))).status).toBe(200);
    expect(seam.quoteTrade.mock.calls[0]![0]).toEqual(sellQuote);
    expect(seam.buildTrade.mock.calls[0]![0]).toEqual(sellBuild);
    for (const body of [{ ...sellBuild, ref: "sharer01" }, { ...sellBuild, minOut: undefined }, { ...sellQuote, action: "claim" }]) {
      const call = "minOut" in body || "ref" in body ? build : quote;
      expect((await call.route.POST(post(call, body))).status).toBe(400);
    }
    expect([seam.quoteTrade.mock.calls.length, seam.buildTrade.mock.calls.length]).toEqual([1, 1]);
  });

  it("send answers only the signature and its pending state, nothing else the send knew", async () => {
    const send = CALLS.find((call) => call.name === "send")!;
    const response = await send.route.POST(post(send));
    expect(await response.json()).toEqual({ signature: SIGNATURE, state: "pending" });
  });

  it("status watches each signature on its own ration per caller, and reads nothing past it", async () => {
    const status = CALLS.find((call) => call.name === "status")!;
    seam.burstV2.mockReturnValue(new Response("{}", { status: 429 }));
    expect((await status.route.POST(post(status))).status).toBe(429);
    expect(seam.burstV2).toHaveBeenCalledWith(`predict-watch:caller-hash:${SIGNATURE}`, 60);
    expect(seam.tradeStatus).not.toHaveBeenCalled();
  });

  it("word a refusal with the app's error code and the Predict code, and a Retry-After where waiting helps", async () => {
    const cases: [Call["name"], string, number, string, string | null][] = [
      ["quote", "price_moved", 400, "invalid_request", null],
      ["quote", "market_not_found", 404, "not_found", null],
      ["build", "not_enough_funds", 400, "invalid_request", null],
      ["build", "switched_off", 503, "capability_unavailable", null],
      ["send", "refused_by_network", 503, "service_unavailable", "3"],
      ["status", "not_prepared_here", 400, "invalid_request", null],
      ["fund", "rate_limited", 429, "rate_limit_exceeded", "10"],
      ["fund", "funding_closed", 503, "capability_unavailable", null],
      ["fund", "unanswered", 503, "service_unavailable", "3"],
      // The fund wallet's SOL: PNL's rent allowance used up, picks paused, one pick in flight.
      ["build", "pick_limit", 429, "quota_exceeded", null],
      ["quote", "picks_paused", 503, "capability_unavailable", null],
      ["send", "in_flight", 429, "rate_limit_exceeded", "5"],
      // A sell: more shares than the wallet holds, or a sale needing rent the wallet cannot pay.
      ["build", "not_enough_shares", 400, "invalid_request", null],
      ["build", "sell_needs_sol", 400, "invalid_request", null],
    ];
    for (const [name, predict, status, house, retryAfter] of cases) {
      const call = CALLS.find((one) => one.name === name)!;
      call.action().mockResolvedValueOnce({ ok: false, code: predict });
      const response = await call.route.POST(post(call));
      expect([name, predict, response.status, response.headers.get("retry-after"), await errorOf(response)]).toMatchObject([name, predict, status, retryAfter, { code: house, predict }]);
    }
  });

  it("take POST only: 405 naming POST while their word is on, the same plain 404 while it is off", async () => {
    const others = (call: Call) => (["GET", "PUT", "PATCH", "DELETE", "OPTIONS"] as const).map((method) => call.route[method](new Request(`http://localhost/api/v2/predict/${call.name}`, { method })));
    for (const call of CALLS) {
      for (const response of await Promise.all(others(call))) {
        expect([call.name, response.status, response.headers.get("allow")]).toEqual([call.name, 405, "POST"]);
      }
    }
    seam.predictPartOn.mockResolvedValue(false);
    for (const call of CALLS) {
      for (const response of await Promise.all(others(call))) {
        expect([call.name, response.status]).toEqual([call.name, 404]);
        expect(await response.text()).not.toMatch(/predict|POST/);
      }
    }
    expect(actions()).toEqual([0, 0, 0, 0, 0, 0]);
  });
});
