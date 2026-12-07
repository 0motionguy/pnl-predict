import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * PREDICT'S PUBLIC READS AT THEIR DOOR: absent while the word `read` is off,
 * before the V2 door or a row; bounded input; stored rows only. And what a read-only web process loads to serve them: the whole
 * import closure inside the feature, followed from each read route, holds no chain client, no key, no relay, no trade
 * or fund code and no Predict environment (those processes hold no key and no node).
 */
vi.mock("server-only", () => ({}));
const seam = vi.hoisted(() => ({ predictPartOn: vi.fn(), guardV2: vi.fn(), listMarkets: vi.fn(), marketBySlug: vi.fn(), predictIndex: vi.fn() }));
vi.mock("@/lib/predict/port/switches", () => ({ predictPartOn: seam.predictPartOn }));
vi.mock("@/app/api/v2/_lib/guard", () => ({ guardV2: seam.guardV2 }));
vi.mock("@/lib/fomo/held-read", () => ({ heldRead: (_name: string, read: () => Promise<unknown>) => read() }));
vi.mock("@/lib/predict/markets", () => ({ listMarkets: seam.listMarkets, marketBySlug: seam.marketBySlug, predictIndex: seam.predictIndex }));

const list = await import("./markets/route");
const one = await import("./markets/[slug]/route");
const index = await import("./index/route");

const get = (path: string) => new Request(`http://localhost${path}`);
const readOne = (slug: string) => one.GET(get(`/api/v2/predict/markets/${slug}`), { params: Promise.resolve({ slug }) });
const code = async (response: Response) => ((await response.json()) as { error: { code: string } }).error.code;
const reads = () => [seam.listMarkets, seam.marketBySlug, seam.predictIndex].map((read) => read.mock.calls.length);

beforeEach(() => {
  vi.resetAllMocks();
  seam.predictPartOn.mockResolvedValue(true);
  seam.guardV2.mockReturnValue(null);
  seam.listMarkets.mockResolvedValue([{ id: "m1" }]);
  seam.marketBySlug.mockResolvedValue({ id: "m1", slug: "a-vs-b" });
  seam.predictIndex.mockResolvedValue({ readAt: "2026-12-04T00:00:00.000Z", byTrader: {}, byInstrument: {} });
});

describe("Predict's public reads", () => {
  it("are absent while reads are switched off: a plain 404 before the door or a row", async () => {
    seam.predictPartOn.mockResolvedValue(false);
    for (const response of [await list.GET(get("/api/v2/predict/markets")), await readOne("a-vs-b"), await index.GET(get("/api/v2/predict/index"))]) {
      const plain = response.clone();
      expect([response.status, await code(response)]).toEqual([404, "not_found"]);
      expect(await plain.text()).not.toMatch(/predict|market/i);
    }
    expect(seam.predictPartOn.mock.calls).toEqual([["read"], ["read"], ["read"]]);
    expect(seam.guardV2).not.toHaveBeenCalled();
    expect(reads()).toEqual([0, 0, 0]);
  });

  it("pass the V2 door with their own names and rations, and answer its refusal as it is", async () => {
    seam.guardV2.mockReturnValue(new Response("{}", { status: 429 }));
    expect([(await list.GET(get("/api/v2/predict/markets"))).status, (await readOne("a-vs-b")).status, (await index.GET(get("/api/v2/predict/index"))).status]).toEqual([429, 429, 429]);
    expect(seam.guardV2.mock.calls.map(([, route, perMinute]) => [route, perMinute])).toEqual([["predict-markets", 60], ["predict-market", 60], ["predict-index", 60]]);
    expect(reads()).toEqual([0, 0, 0]);
  });

  it("list by at most one known category and one status group, and refuse anything else before a row", async () => {
    for (const query of ["?category=", "?category=memes", "?category=TRADER_VS", "?filter=open", "?filter=", "?filter=active&filter=closed", "?category=perps&category=perps", "?limit=500", "?filter=active&x=1"]) {
      const response = await list.GET(get(`/api/v2/predict/markets${query}`));
      expect([query, response.status, await code(response)]).toEqual([query, 400, "invalid_request"]);
    }
    expect(seam.listMarkets).not.toHaveBeenCalled();
    const all = await list.GET(get("/api/v2/predict/markets"));
    expect([all.status, await all.json()]).toEqual([200, { readAt: expect.any(String), markets: [{ id: "m1" }] }]);
    const { PREDICT_CATEGORY_IDS } = await import("@/lib/predict/contract");
    const category = PREDICT_CATEGORY_IDS[0];
    expect((await list.GET(get(`/api/v2/predict/markets?category=${category}&filter=resolved`))).status).toBe(200);
    expect(seam.listMarkets.mock.calls).toEqual([[{}], [{ category, filter: "resolved" }]]);
  });

  it("read one market by a bounded slug, and say 404 for a slug that is not one or a market that is not public", async () => {
    for (const slug of ["A-vs-B", "a_vs_b", "a".repeat(65), "..", "a%20b"]) expect([slug, (await readOne(slug)).status]).toEqual([slug, 404]);
    expect(seam.marketBySlug).not.toHaveBeenCalled();
    seam.marketBySlug.mockResolvedValueOnce(null);
    expect((await readOne("draft-market")).status).toBe(404);
    const response = await readOne("a-vs-b");
    expect([response.status, await response.json()]).toEqual([200, { readAt: expect.any(String), market: { id: "m1", slug: "a-vs-b" } }]);
    expect(seam.marketBySlug.mock.calls).toEqual([["draft-market"], ["a-vs-b"]]);
  });

  it("serve the index as one answer for everybody, and refuse a parameter", async () => {
    expect((await index.GET(get("/api/v2/predict/index?trader=hl:0x1"))).status).toBe(400);
    const response = await index.GET(get("/api/v2/predict/index"));
    expect([response.status, await response.json()]).toEqual([200, { readAt: "2026-12-04T00:00:00.000Z", byTrader: {}, byInstrument: {} }]);
    expect(seam.predictIndex).toHaveBeenCalledTimes(1);
  });

  it("take GET only: 405 naming GET while reads are on, the same plain 404 while they are off", async () => {
    const others = () => [list, one, index].flatMap((route) => [route.POST(), route.PUT(), route.PATCH(), route.DELETE(), route.OPTIONS()]);
    for (const response of await Promise.all(others())) expect([response.status, response.headers.get("allow")]).toEqual([405, "GET"]);
    seam.predictPartOn.mockResolvedValue(false);
    for (const response of await Promise.all(others())) {
      expect(response.status).toBe(404);
      expect(await response.text()).not.toMatch(/predict|GET/);
    }
    expect(reads()).toEqual([0, 0, 0]);
  });
});

describe("what a read-only web process loads to serve them", () => {
  const root = process.cwd();
  const rel = (file: string) => relative(root, file).replace(/\\/g, "/");
  /** An import of the feature, resolved to its file; null for anything outside Predict. */
  const insideFeature = (spec: string, from: string): string | null => {
    const base = spec.startsWith("@/") ? join(root, "src", spec.slice(2)) : spec.startsWith(".") ? resolve(from, "..", spec) : null;
    if (base === null) return null;
    const file = [`${base}.ts`, `${base}.tsx`, join(base, "index.ts")].find((candidate) => existsSync(candidate));
    return file !== undefined && /^src\/(?:lib\/predict|app\/api\/v2\/predict)\//.test(rel(file)) ? file : null;
  };
  const ROUTES = ["markets/route.ts", "markets/[slug]/route.ts", "index/route.ts"].map((file) => join(root, "src/app/api/v2/predict", file));

  it("is a closure of stored reads: no chain client, key, relay, trade, fund or Predict environment", () => {
    const closure = new Set<string>();
    const outside = new Set<string>();
    const queue = [...ROUTES];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (closure.has(file)) continue;
      closure.add(file);
      for (const [, spec] of readFileSync(file, "utf8").matchAll(/(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g)) {
        const next = insideFeature(spec!, file);
        if (next !== null) queue.push(next);
        else outside.add(spec!);
      }
    }
    const files = [...closure].map(rel).sort();
    // The closure was followed: the read module, the contract, the switch and the shared door.
    for (const expected of ["src/lib/predict/markets.ts", "src/lib/predict/contract.ts", "src/app/api/v2/predict/_lib/reads.ts"]) expect(files).toContain(expected);
    for (const file of files) {
      expect(file, `${file} is nothing a read-only web process's read may load`).not.toMatch(/predict\/(?:wall|engine|relay|send|book|fund|trade|fees)\.ts$|predict\/port\/(?:env|keys|referral)\.ts$|predict\/(?:fund|quote|build|send|status|positions)\/|_lib\/http\.ts$/);
      expect(readFileSync(join(root, file), "utf8"), `${file} reads a Predict variable`).not.toMatch(/process\.env\.PNL_PREDICT_/);
    }
    // And nothing outside the feature that is a chain client or a signer.
    for (const spec of outside) expect(spec, `the public reads import ${spec}`).not.toMatch(/^@solana\/|^@pm-amm\/|^@anchor-lang\/|^@coral-xyz\/|^bs58$|tweetnacl/);
  });
});
