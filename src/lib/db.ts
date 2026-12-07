import { PrismaPg } from "@prisma/adapter-pg";

import { PrismaClient } from "@/generated/prisma/client";

/**
 * SHIM for the host app's database accessor. The library only ever calls `db()` and expects a Prisma client generated
 * from prisma/schema.prisma. The app's own module adds a named, measured pool and statement statistics; this one keeps
 * the parts the library's behaviour depends on: one lazy client per process, a bounded statement time, and the session
 * zone pinned to UTC (the zone-less timestamp columns hold UTC wall time).
 *
 * Never constructed at module top level: call `db()` inside a function, so importing a module needs no database.
 */
const holder = globalThis as unknown as { __pnlPredictPrisma?: PrismaClient };

const STATEMENT_TIMEOUT_MS = 30_000;
const POOL_CONNECTION_TIMEOUT_MS = 5_000;

export function db(): PrismaClient {
  if (holder.__pnlPredictPrisma === undefined) {
    const connectionString = process.env.DATABASE_URL?.trim();
    if (!connectionString) throw new Error("DATABASE_URL is not set");
    const adapter = new PrismaPg({
      connectionString,
      max: 10,
      connectionTimeoutMillis: POOL_CONNECTION_TIMEOUT_MS,
      statement_timeout: STATEMENT_TIMEOUT_MS,
      options: "-c TimeZone=UTC",
    });
    holder.__pnlPredictPrisma = new PrismaClient({ adapter });
  }
  return holder.__pnlPredictPrisma;
}
