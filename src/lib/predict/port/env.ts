import { PREDICT_NETWORK } from "@/lib/predict/contract";

/**
 * PREDICT'S OWN ENVIRONMENT. A file of its own, apart from the app's environment module, read lazily, and set only
 * on the server process that builds, sends, settles and pays: a read-only web process gets these blank.
 *
 * WHAT A HOST CAN SET
 *   PNL_PREDICT_ENABLED=1                  the process switch (the Config row `predict.on` gates each part besides it)
 *   PNL_PREDICT_CHAIN                      must be the literal `solana:devnet`. THERE IS NO DEFAULT: unset or anything
 *                                          else and every money path refuses (a mainnet default is deliberately
 *                                          absent)
 *   PNL_PREDICT_RPC_URLS                   comma list of Devnet nodes for reads and sends
 *   PNL_PREDICT_OPERATOR_RPC_URL           the node the operator's actions and the worker use (create, resolve, pay)
 *   PNL_PREDICT_AUTHORITY_KEYPAIR_FILE     creates, seeds and resolves markets; never signs for an anonymous request
 *   PNL_PREDICT_FUND_KEYPAIR_FILE          the top-up float and every trade's fee payer: the only key an anonymous
 *                                          request can cause to sign
 *   PNL_PREDICT_PAYOUT_KEYPAIR_FILE        pays held earnings
 *   PNL_PREDICT_RELAY_SECRET               the build tag's key, 32 characters or more, never the session secret
 *
 * A key file is an absolute path outside the checkout, holding the 64-byte JSON array Solana's tools write. No value
 * is ever logged; a missing or malformed one is named by its variable.
 */
export interface PredictEnv {
  enabled: boolean;
  /** Null unless the host says `solana:devnet` exactly. */
  chain: typeof PREDICT_NETWORK | null;
  rpcUrls: string[];
  operatorRpcUrl: string | null;
  authorityKeypairFile: string | null;
  fundKeypairFile: string | null;
  payoutKeypairFile: string | null;
  relaySecret: string | null;
  /** Variables that were set but could not be used, by name (never their values). */
  problems: string[];
}

const set = (value: string | undefined): string | null => value?.trim() || null;

function url(name: string, value: string | null, problems: string[]): string | null {
  if (value === null) return null;
  if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol)) {
    problems.push(name);
    return null;
  }
  return value;
}

function keyFile(name: string, value: string | null, problems: string[]): string | null {
  if (value === null) return null;
  // Absolute (POSIX or a Windows drive), and a .json file.
  if (!/^(\/|[A-Za-z]:[\\/])/.test(value) || !value.endsWith(".json")) {
    problems.push(name);
    return null;
  }
  return value;
}

/** Each variable read by its own name off `process.env`, so a scan of the code finds every one. */
export function parsePredictEnv(): PredictEnv {
  const problems: string[] = [];
  const chainRaw = set(process.env.PNL_PREDICT_CHAIN);
  if (chainRaw !== null && chainRaw !== PREDICT_NETWORK) problems.push("PNL_PREDICT_CHAIN");
  const rpcUrls = (set(process.env.PNL_PREDICT_RPC_URLS) ?? "")
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => url("PNL_PREDICT_RPC_URLS", entry, problems))
    .filter((entry): entry is string => entry !== null);
  return {
    enabled: process.env.PNL_PREDICT_ENABLED === "1",
    chain: chainRaw === PREDICT_NETWORK ? PREDICT_NETWORK : null,
    rpcUrls: [...new Set(rpcUrls)],
    operatorRpcUrl: url("PNL_PREDICT_OPERATOR_RPC_URL", set(process.env.PNL_PREDICT_OPERATOR_RPC_URL), problems),
    authorityKeypairFile: keyFile("PNL_PREDICT_AUTHORITY_KEYPAIR_FILE", set(process.env.PNL_PREDICT_AUTHORITY_KEYPAIR_FILE), problems),
    fundKeypairFile: keyFile("PNL_PREDICT_FUND_KEYPAIR_FILE", set(process.env.PNL_PREDICT_FUND_KEYPAIR_FILE), problems),
    payoutKeypairFile: keyFile("PNL_PREDICT_PAYOUT_KEYPAIR_FILE", set(process.env.PNL_PREDICT_PAYOUT_KEYPAIR_FILE), problems),
    relaySecret: set(process.env.PNL_PREDICT_RELAY_SECRET),
    problems: [...new Set(problems)],
  };
}

let cached: PredictEnv | null = null;

/** Lazy and cached: never read at module top level. */
export function predictEnv(): PredictEnv {
  cached ??= parsePredictEnv();
  return cached;
}

/** Tests only: the next read parses the environment again. */
export function resetPredictEnv(): void {
  cached = null;
}
