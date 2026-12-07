import "server-only";

import { readFileSync } from "node:fs";

import { Keypair } from "@solana/web3.js";

import { predictEnv } from "./env";

/**
 * PREDICT'S THREE KEYS: three wallets, three jobs. Read from their files on first use and kept
 * in this process; never logged, never returned by any route, never sent anywhere. A key that is missing or
 * unreadable answers null, and the part that needs it refuses by itself.
 *
 *   authority  creates, seeds and resolves markets (operator actions and the worker only)
 *   fund       pays every trade's network fee and the occasional test-dollar top-up: the only key an anonymous
 *              request can cause to sign, and then only bytes this server built and tagged (relay.ts)
 *   payout     pays held earnings (judging week)
 *
 * The three must be different keys: one file named twice is refused, so a slip can never make the authority the
 * fee payer of an anonymous request.
 */
export type PredictKeyRole = "authority" | "fund" | "payout";

const loaded = new Map<PredictKeyRole, Keypair | null>();

function fileOf(role: PredictKeyRole): string | null {
  const env = predictEnv();
  return role === "authority" ? env.authorityKeypairFile : role === "fund" ? env.fundKeypairFile : env.payoutKeypairFile;
}

/** Parse Solana's key file shape: a JSON array of 64 bytes. Null for anything else. */
export function keypairFromJson(text: string): Keypair | null {
  try {
    const bytes: unknown = JSON.parse(text);
    if (!Array.isArray(bytes) || bytes.length !== 64 || !bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) return null;
    return Keypair.fromSecretKey(Uint8Array.from(bytes as number[]));
  } catch {
    return null;
  }
}

const ROLES = ["authority", "fund", "payout"] as const;

function readKey(file: string | null): Keypair | null {
  if (file === null) return null;
  try {
    return keypairFromJson(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** All three are read together on first use, so a file or a key named for two roles is caught whichever is asked first. */
export function predictKey(role: PredictKeyRole): Keypair | null {
  if (loaded.size === 0) {
    const files = ROLES.map(fileOf);
    const keys = ROLES.map((_, i) => (files[i] !== null && files.filter((f) => f === files[i]).length === 1 ? readKey(files[i]!) : null));
    ROLES.forEach((each, i) => {
      const key = keys[i] ?? null;
      // Two roles holding the SAME key are refused too (two paths to one secret).
      const shared = key !== null && keys.some((other, j) => j !== i && other !== null && other.publicKey.equals(key.publicKey));
      loaded.set(each, shared ? null : key);
    });
  }
  return loaded.get(role) ?? null;
}

/** Tests only. */
export function forgetPredictKeys(): void {
  loaded.clear();
}
