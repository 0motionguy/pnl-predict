import { PublicKey } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * THE DEVNET WALL ITSELF. Every other Predict test fakes the wall; this one runs the
 * real one: the real web3.js Connection against scripted JSON-RPC nodes behind a stubbed fetch. What it holds:
 * no process switch or no Devnet chain refuses before any node is asked; a node that answers mainnet's genesis hash is
 * refused for good and logged; an unanswered node is skipped and asked again later; a thrown call moves to the next
 * node; the operator's own node comes first for the operator; the collateral is the Devnet test dollar and nothing else.
 */
vi.mock("server-only", () => ({}));
const logged = vi.hoisted(() => [] as unknown[][]);
vi.mock("@/lib/observability/log", () => ({ log: (...args: unknown[]) => logged.push(args) }));

const { DEVNET_GENESIS_HASH, MAINNET_GENESIS_HASH, MAINNET_USDC_MINT, TEST_USDC_MINT } = await import("./contract");
const { resetPredictEnv } = await import("./port/env");
const { assertTestCollateral, connectionFor, devnetNode, forgetWallVerdicts, walledGenesis, withDevnet } = await import("./wall");

type Node = { genesis: string | "hang" | "error"; slot?: number | "throw" };
let nodes: Record<string, Node> = {};
const asked: string[] = [];

/** One scripted JSON-RPC node per host: getGenesisHash answers its genesis, getSlot its slot. */
async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const host = new URL(String(input)).host;
  const node = nodes[host];
  const body = JSON.parse(String(init?.body ?? "{}")) as { id: string; method: string };
  asked.push(`${host}:${body.method}`);
  if (node === undefined) throw new TypeError("fetch failed");
  const answer = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }), { status: 200, headers: { "content-type": "application/json" } });
  if (body.method === "getGenesisHash") {
    if (node.genesis === "hang") throw new DOMException("The operation was aborted due to timeout", "TimeoutError");
    if (node.genesis === "error") return new Response("bad gateway", { status: 502 });
    return answer(node.genesis);
  }
  if (body.method === "getSlot") {
    if (node.slot === "throw") return new Response(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { code: -32005, message: "Node is behind" } }), { status: 200 });
    return answer(node.slot ?? 1);
  }
  throw new Error(`unscripted ${body.method}`);
}

const configure = (env: Record<string, string>) => {
  for (const [name, value] of Object.entries({ PNL_PREDICT_ENABLED: "1", PNL_PREDICT_CHAIN: "solana:devnet", PNL_PREDICT_RPC_URLS: "", PNL_PREDICT_OPERATOR_RPC_URL: "", ...env })) vi.stubEnv(name, value);
  resetPredictEnv();
};
const slot = (purpose: "trade" | "operator" = "trade") => withDevnet(purpose, (connection) => connection.getSlot());

beforeEach(() => {
  nodes = {};
  asked.length = 0;
  logged.length = 0;
  forgetWallVerdicts();
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  resetPredictEnv();
});

describe("the Devnet wall", () => {
  it("refuses before any node is asked while the process switch is off or the chain is not the literal solana:devnet", async () => {
    nodes = { "a.test": { genesis: DEVNET_GENESIS_HASH } };
    configure({ PNL_PREDICT_ENABLED: "", PNL_PREDICT_RPC_URLS: "https://a.test" });
    expect(await slot()).toMatchObject({ ok: false, reason: "process_off" });
    expect(await devnetNode("trade")).toEqual({ ok: false, reason: "process_off" });
    for (const chain of ["", "solana:mainnet", "solana:mainnet-beta", "devnet"]) {
      configure({ PNL_PREDICT_CHAIN: chain, PNL_PREDICT_RPC_URLS: "https://a.test" });
      expect([chain, await slot()]).toMatchObject([chain, { ok: false, reason: "not_devnet" }]);
      expect([chain, await devnetNode("operator")]).toEqual([chain, { ok: false, reason: "not_devnet" }]);
    }
    configure({ PNL_PREDICT_RPC_URLS: "" });
    expect(await slot()).toMatchObject({ ok: false, reason: "no_node" });
    expect(asked).toEqual([]);
  });

  it("refuses a node that answers mainnet's genesis hash, for good, loudly, and never sends it a call", async () => {
    nodes = { "main.test": { genesis: MAINNET_GENESIS_HASH, slot: 7 } };
    configure({ PNL_PREDICT_RPC_URLS: "https://main.test/?api-key=secret" });
    expect(await slot()).toMatchObject({ ok: false, reason: "wrong_genesis" });
    expect(await devnetNode("trade")).toEqual({ ok: false, reason: "wrong_genesis" });
    // Asked once for its genesis in this process, never for anything else.
    expect(asked).toEqual(["main.test:getGenesisHash"]);
    expect(logged).toEqual([["error", "predict.wall", { event: "wrong_genesis", host: "main.test", mainnet: true }]]);
    // A log line names the host, never the URL and the key riding in it.
    expect(JSON.stringify(logged)).not.toContain("secret");
  });

  it("passes the call to the first node that answers Devnet's genesis, after a wrong one", async () => {
    nodes = { "main.test": { genesis: MAINNET_GENESIS_HASH, slot: 7 }, "dev.test": { genesis: DEVNET_GENESIS_HASH, slot: 42 } };
    configure({ PNL_PREDICT_RPC_URLS: "https://main.test,https://dev.test" });
    expect(await slot()).toEqual({ ok: true, value: 42 });
    const node = await devnetNode("trade");
    expect(node).toMatchObject({ ok: true, url: "https://dev.test" });
    expect(asked.filter((line) => line.endsWith("getSlot"))).toEqual(["dev.test:getSlot"]);
    // Each verdict is kept: the second pass asks no node for its genesis again.
    expect(asked.filter((line) => line.endsWith("getGenesisHash"))).toEqual(["main.test:getGenesisHash", "dev.test:getGenesisHash"]);
  });

  it("stamps Devnet's genesis only on a connection to a node the wall passed (the build answer's genesisHash)", async () => {
    nodes = { "main.test": { genesis: MAINNET_GENESIS_HASH }, "dev.test": { genesis: DEVNET_GENESIS_HASH } };
    configure({ PNL_PREDICT_RPC_URLS: "https://main.test,https://dev.test" });
    // Before the wall asked anything, no node is vouched for.
    expect(walledGenesis(connectionFor("https://dev.test"))).toBeNull();
    const node = await devnetNode("trade");
    if (!node.ok) throw new Error(node.reason);
    expect(walledGenesis(node.connection)).toBe(DEVNET_GENESIS_HASH);
    // A node that answered mainnet's genesis, and one never asked, are never stamped.
    expect(walledGenesis(connectionFor("https://main.test"))).toBeNull();
    expect(walledGenesis(connectionFor("https://other.test"))).toBeNull();
  });

  it("skips a node that does not answer its genesis, and asks it again next time", async () => {
    nodes = { "slow.test": { genesis: "hang" }, "dev.test": { genesis: DEVNET_GENESIS_HASH, slot: 5 } };
    configure({ PNL_PREDICT_RPC_URLS: "https://slow.test,https://dev.test" });
    expect(await slot()).toEqual({ ok: true, value: 5 });
    expect(await slot()).toEqual({ ok: true, value: 5 });
    expect(asked.filter((line) => line.startsWith("slow.test"))).toEqual(["slow.test:getGenesisHash", "slow.test:getGenesisHash"]);
    nodes = { "slow.test": { genesis: "error" } };
    configure({ PNL_PREDICT_RPC_URLS: "https://slow.test" });
    forgetWallVerdicts();
    expect(await slot()).toMatchObject({ ok: false, reason: "node_unanswered" });
    expect(await devnetNode("trade")).toEqual({ ok: false, reason: "node_unanswered" });
  });

  it("moves a call that throws on one Devnet node to the next, and says unanswered when every node threw", async () => {
    nodes = { "behind.test": { genesis: DEVNET_GENESIS_HASH, slot: "throw" }, "dev.test": { genesis: DEVNET_GENESIS_HASH, slot: 9 } };
    configure({ PNL_PREDICT_RPC_URLS: "https://behind.test,https://dev.test" });
    expect(await slot()).toEqual({ ok: true, value: 9 });
    expect(asked.filter((line) => line.endsWith("getSlot"))).toEqual(["behind.test:getSlot", "dev.test:getSlot"]);
    nodes = { "behind.test": { genesis: DEVNET_GENESIS_HASH, slot: "throw" } };
    configure({ PNL_PREDICT_RPC_URLS: "https://behind.test" });
    const answer = await slot();
    expect(answer).toMatchObject({ ok: false, reason: "node_unanswered" });
    expect(answer.ok ? null : answer.error).toBeInstanceOf(Error);
  });

  it("gives the operator its own node first and the trade calls the shared list only", async () => {
    nodes = { "ops.test": { genesis: DEVNET_GENESIS_HASH, slot: 1 }, "dev.test": { genesis: DEVNET_GENESIS_HASH, slot: 2 } };
    configure({ PNL_PREDICT_RPC_URLS: "https://dev.test", PNL_PREDICT_OPERATOR_RPC_URL: "https://ops.test" });
    expect(await slot("operator")).toEqual({ ok: true, value: 1 });
    expect(await slot("trade")).toEqual({ ok: true, value: 2 });
    expect(asked.filter((line) => line.endsWith("getSlot"))).toEqual(["ops.test:getSlot", "dev.test:getSlot"]);
  });

  it("takes the Devnet test dollar as collateral and nothing else, USDC least of all", () => {
    expect(() => assertTestCollateral(TEST_USDC_MINT)).not.toThrow();
    expect(() => assertTestCollateral(new PublicKey(TEST_USDC_MINT))).not.toThrow();
    for (const mint of [MAINNET_USDC_MINT, new PublicKey(MAINNET_USDC_MINT), "So11111111111111111111111111111111111111112", ""]) {
      expect(() => assertTestCollateral(mint)).toThrow(/Devnet test dollar/);
    }
  });
});
