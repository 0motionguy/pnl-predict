import { afterEach, describe, expect, it, vi } from "vitest";

import { parsePredictEnv } from "./env";

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("Predict's environment", () => {
  it("has NO default chain: unset is null, and every money path refuses", () => {
    vi.stubEnv("PNL_PREDICT_CHAIN", "");
    const env = parsePredictEnv();
    expect(env.chain).toBeNull();
    expect(env.problems).toEqual([]);
  });

  it("takes only the literal solana:devnet, and names anything else as a problem", () => {
    vi.stubEnv("PNL_PREDICT_CHAIN", "solana:devnet");
    expect(parsePredictEnv().chain).toBe("solana:devnet");
    for (const wrong of ["solana:mainnet", "devnet", "SOLANA:DEVNET", "solana:testnet"]) {
      vi.stubEnv("PNL_PREDICT_CHAIN", wrong);
      const env = parsePredictEnv();
      expect(env.chain).toBeNull();
      expect(env.problems).toContain("PNL_PREDICT_CHAIN");
    }
  });

  it("reads the node list, drops duplicates and names a URL that is not one", () => {
    vi.stubEnv("PNL_PREDICT_RPC_URLS", "https://a.example/rpc, https://a.example/rpc ,ftp://b.example,not a url");
    const env = parsePredictEnv();
    expect(env.rpcUrls).toEqual(["https://a.example/rpc"]);
    expect(env.problems).toEqual(["PNL_PREDICT_RPC_URLS"]);
  });

  it("takes key files only as absolute .json paths, naming the variable and never the value", () => {
    vi.stubEnv("PNL_PREDICT_FUND_KEYPAIR_FILE", "keys/fund.json");
    vi.stubEnv("PNL_PREDICT_AUTHORITY_KEYPAIR_FILE", "/opt/predict/authority.json");
    vi.stubEnv("PNL_PREDICT_PAYOUT_KEYPAIR_FILE", "D:\\keys\\payout.json");
    const env = parsePredictEnv();
    expect(env.fundKeypairFile).toBeNull();
    expect(env.authorityKeypairFile).toBe("/opt/predict/authority.json");
    expect(env.payoutKeypairFile).toBe("D:\\keys\\payout.json");
    expect(env.problems).toEqual(["PNL_PREDICT_FUND_KEYPAIR_FILE"]);
    expect(JSON.stringify(env.problems)).not.toContain("keys/fund.json");
  });

  it("is off unless PNL_PREDICT_ENABLED is exactly 1", () => {
    vi.stubEnv("PNL_PREDICT_ENABLED", "true");
    expect(parsePredictEnv().enabled).toBe(false);
    vi.stubEnv("PNL_PREDICT_ENABLED", "1");
    expect(parsePredictEnv().enabled).toBe(true);
  });
});
