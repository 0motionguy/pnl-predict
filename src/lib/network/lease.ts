import { db } from "@/lib/db";
import { sanitizeErrorText } from "@/lib/errors";

/**
 * SHIM for the host app's database lease (the worker holds one so a single process leads at a time; worker.ts). A
 * compare-and-swap on one Config row whose value is `{ owner, expiresAt }` as JSON:
 *
 *   no row             create it; a failed create means another process won the race (false)
 *   the row is mine    CAS on the exact text just read, so a takeover between the read and the write is noticed
 *   somebody else's    takeable only once `expiresAt` has passed, by the same CAS, so exactly one contender wins
 *
 * A value that is not a readable lease is treated as takeable, and said in the log.
 */
type Lease = { owner: string; expiresAt: string };

export function parseLease(raw: string, key: string): Lease | null {
  try {
    const value = JSON.parse(raw) as Partial<Lease>;
    if (typeof value?.owner === "string" && value.owner !== "" && typeof value.expiresAt === "string" && Number.isFinite(Date.parse(value.expiresAt))) {
      return { owner: value.owner, expiresAt: value.expiresAt };
    }
  } catch {
    // falls through: "this is not a lease" is one outcome
  }
  console.warn(`[lease] ${key} does not hold a readable lease; treating it as takeable`);
  return null;
}

export async function acquireLease(owner: string, now: Date, ttlMs: number, key: string): Promise<boolean> {
  const held = await db().config.findUnique({ where: { key } });
  const mine = JSON.stringify({ owner, expiresAt: new Date(now.getTime() + ttlMs).toISOString() } satisfies Lease);
  if (held === null) {
    try {
      await db().config.create({ data: { key, value: mine } });
      return true;
    } catch (error) {
      console.error(sanitizeErrorText(`[lease] could not claim an empty lease (usually a lost race): ${String((error as Error)?.message ?? error)}`));
      return false;
    }
  }
  const lease = parseLease(held.value, key);
  const isMine = lease?.owner === owner;
  const lapsed = lease === null || Date.parse(lease.expiresAt) <= now.getTime();
  if (!isMine && !lapsed) return false;
  const { count } = await db().config.updateMany({ where: { key, value: held.value }, data: { value: mine } });
  return count === 1;
}
