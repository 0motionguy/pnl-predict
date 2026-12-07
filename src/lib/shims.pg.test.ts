import { PGlite } from "@electric-sql/pglite";
import { PGLiteSocketServer } from "@electric-sql/pglite-socket";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * THE SHIMS THIS REPO ADDS IN PLACE OF THE HOST APP'S MODULES, on a real Postgres engine (PGlite, in memory). The
 * library's own suites replace `db` with a test client; this file runs the shims themselves: the real `db()` accessor,
 * the lease the worker holds, the held read the switch uses, and the error line every log takes.
 */

let pg: PGlite;
let server: PGLiteSocketServer;

beforeAll(async () => {
  pg = new PGlite();
  server = new PGLiteSocketServer({ db: pg, host: "127.0.0.1", port: 0, maxConnections: 4 });
  await server.start();
  await pg.exec(`CREATE TABLE "Config" ("key" TEXT PRIMARY KEY, "value" TEXT NOT NULL, "updatedAt" TIMESTAMP(3) NOT NULL)`);
  process.env.DATABASE_URL = `postgresql://postgres:postgres@${server.getServerConn()}/postgres`;
});

afterAll(async () => {
  const { db } = await import("@/lib/db");
  await db().$disconnect();
  await server.stop();
  await pg.close();
});

describe("db()", () => {
  it("is one lazy client that reads and writes the Config row", async () => {
    const { db } = await import("@/lib/db");
    expect(db()).toBe(db());
    await db().config.create({ data: { key: "predict.on", value: "read" } });
    expect((await db().config.findUnique({ where: { key: "predict.on" } }))?.value).toBe("read");
  });
});

describe("acquireLease", () => {
  it("one owner leads; another takes over only once the lease has lapsed", async () => {
    const { acquireLease } = await import("@/lib/network/lease");
    const now = new Date("2026-12-06T00:00:00Z");
    expect(await acquireLease("a", now, 60_000, "predict.lease.test")).toBe(true);
    expect(await acquireLease("b", now, 60_000, "predict.lease.test")).toBe(false);
    expect(await acquireLease("a", new Date(now.getTime() + 30_000), 60_000, "predict.lease.test")).toBe(true);
    expect(await acquireLease("b", new Date(now.getTime() + 200_000), 60_000, "predict.lease.test")).toBe(true);
  });
});

describe("heldRead", () => {
  it("serves the held answer inside the fresh window and reads again after forgetHeldRead", async () => {
    const { forgetHeldRead, heldRead } = await import("@/lib/fomo/held-read");
    let reads = 0;
    const read = async () => ++reads;
    expect(await heldRead("shim-test", read, 60_000, 60_000)).toBe(1);
    expect(await heldRead("shim-test", read, 60_000, 60_000)).toBe(1);
    forgetHeldRead("shim-test");
    expect(await heldRead("shim-test", read, 60_000, 60_000)).toBe(2);
  });
});

describe("describeFailure", () => {
  it("names the failure and keeps a credential out of the line", async () => {
    const { describeFailure } = await import("@/lib/errors");
    const line = describeFailure(new Error("fetch https://node.example/?api-key=not-a-real-key failed; Authorization: Bearer xyz.abc"));
    expect(line).toMatch(/^Error: fetch https:\/\/node\.example\/\?api-key=\[REDACTED\] failed/);
    expect(line).not.toContain("not-a-real-key");
    expect(line).not.toContain("xyz.abc");
  });
});
