import { readFileSync } from "node:fs";

import { PGlite } from "@electric-sql/pglite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

/**
 * PREDICT'S REVIEWED SQL, ON A REAL POSTGRES ENGINE (PGlite, in memory; no database is touched). Both files are applied
 * in the order the release sorts them, then both again, the way a re-run release applies them, and must leave exactly
 * the columns, types, nullability and index names the Prisma schema declares for the ten Predict models, so the
 * flagless push after them has nothing to do.
 */

const SQL = readFileSync("prisma/sql/2026-12-05-zz-predict.sql", "utf8");
const SQL_RATIONS = readFileSync("prisma/sql/2026-12-05-zzz-predict-operator-and-rations.sql", "utf8");
const SCHEMA = readFileSync("prisma/schema.prisma", "utf8");
let pg: PGlite;

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(SQL);
  await pg.exec(SQL_RATIONS);
  await pg.exec(SQL);
  await pg.exec(SQL_RATIONS);
});
afterAll(async () => {
  await pg.close();
});

const PG_TYPE: Record<string, string> = {
  String: "text",
  BigInt: "bigint",
  Int: "integer",
  Boolean: "boolean",
  Float: "double precision",
  Json: "jsonb",
  DateTime: "timestamp with time zone",
};

interface Model {
  name: string;
  fields: { name: string; type: string; optional: boolean; unique: boolean; id: boolean }[];
  blocks: string[];
}

function predictModels(): Model[] {
  const models: Model[] = [];
  for (const [, name, body] of SCHEMA.matchAll(/^model\s+(Predict\w+)\s*\{([\s\S]*?)^\}/gm)) {
    const fields: Model["fields"] = [];
    const blocks: string[] = [];
    for (const line of body!.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.startsWith("///") || trimmed === "") continue;
      if (trimmed.startsWith("@@")) {
        blocks.push(trimmed);
        continue;
      }
      const match = /^(\w+)\s+(\w+)(\?)?(.*)$/.exec(trimmed);
      if (match === null) continue;
      fields.push({ name: match[1]!, type: match[2]!, optional: match[3] === "?", unique: /@unique\b/.test(match[4]!), id: /@id\b/.test(match[4]!) });
    }
    models.push({ name: name!, fields, blocks });
  }
  return models;
}

function expectedIndexes(model: Model): string[] {
  const names: string[] = [];
  const idField = model.fields.find((field) => field.id);
  const compositeId = model.blocks.find((block) => block.startsWith("@@id("));
  if (idField !== undefined || compositeId !== undefined) names.push(`${model.name}_pkey`);
  for (const field of model.fields) if (field.unique) names.push(`${model.name}_${field.name}_key`);
  for (const block of model.blocks) {
    const match = /^@@(unique|index)\(\[([^\]]+)\]/.exec(block);
    if (match === null) continue;
    const columns = match[2]!.split(",").map((column) => column.trim());
    names.push(`${model.name}_${columns.join("_")}_${match[1] === "unique" ? "key" : "idx"}`);
  }
  return names.sort();
}

describe("prisma/sql/2026-12-05-zz-predict.sql + 2026-12-05-zzz-predict-operator-and-rations.sql", () => {
  const models = predictModels();

  it("covers the ten Predict models the schema declares", () => {
    expect(models.map((model) => model.name).sort()).toEqual([
      "PredictAccrual",
      "PredictDecision",
      "PredictEvidence",
      "PredictFunding",
      "PredictMarket",
      "PredictOperatorAction",
      "PredictPayout",
      "PredictPrice",
      "PredictReferral",
      "PredictTrade",
    ]);
  });

  for (const model of models) {
    it(`${model.name}: the same columns, types and nullability as the schema`, async () => {
      const { rows } = await pg.query<{ column_name: string; data_type: string; is_nullable: string }>(
        `SELECT column_name, data_type, is_nullable FROM information_schema.columns WHERE table_name = $1 ORDER BY column_name`,
        [model.name],
      );
      const actual = rows.map((row) => [row.column_name, row.data_type, row.is_nullable === "YES"]);
      const expected = model.fields.map((field) => [field.name, PG_TYPE[field.type], field.optional]).sort((a, b) => String(a[0]).localeCompare(String(b[0]), "en"));
      expect(actual.sort((a, b) => String(a[0]).localeCompare(String(b[0]), "en"))).toEqual(expected);
    });

    it(`${model.name}: the index names Prisma gives`, async () => {
      const { rows } = await pg.query<{ indexname: string }>(`SELECT indexname FROM pg_indexes WHERE tablename = $1 ORDER BY indexname`, [model.name]);
      expect(rows.map((row) => row.indexname).sort()).toEqual(expectedIndexes(model));
    });
  }

  it("keeps one decision per market and one evidence row per observation", async () => {
    await pg.exec(`INSERT INTO "PredictDecision" ("marketId","side","evidenceVersion","values","decidedBy") VALUES ('m1','no',1,'[]','op')`);
    await expect(pg.exec(`INSERT INTO "PredictDecision" ("marketId","side","evidenceVersion","values","decidedBy") VALUES ('m1','yes',1,'[]','op')`)).rejects.toThrow();
    const row = `('e1','m1','hl:0xa','start','start',now(),now(),'1.5','00',NULL)`;
    await pg.exec(`INSERT INTO "PredictEvidence" ("id","marketId","subject","observation","role","sourceAt","readAt","value","sha256","rawText") VALUES ${row}`);
    await expect(pg.exec(`INSERT INTO "PredictEvidence" ("id","marketId","subject","observation","role","sourceAt","readAt","value","sha256","rawText") VALUES ${row.replace("'e1'", "'e2'")}`)).rejects.toThrow();
  });

  it("never lets one round slot open twice, while ordinary markets (no pair) coexist", async () => {
    const insert = (id: string, engine: number, pair: string | null) =>
      pg.exec(
        `INSERT INTO "PredictMarket" ("id","slug","category","template","question","yesLabel","noLabel","subjects","rules","beneficiaries","opensAt","closesAt","measureFrom","observesAt","resolvesAfter","engineMarketId","marketAddress","authority","seedMicro","initialPriceBps","pairKey","slotStart","createdBy","updatedAt")
         VALUES ('${id}','${id}','trader_vs','head_to_head','q','Yes','No','[]','{}','[]',now(),now(),now(),now(),now(),${engine},'addr${engine}','auth',50000000,5000,${pair === null ? "NULL" : `'${pair}'`},${pair === null ? "NULL" : "'2026-12-05T13:00:00Z'"},'op',now())`,
      );
    await insert("a", 1, null);
    await insert("b", 2, null);
    await insert("c", 3, "hl:0xa|hl:0xb");
    await expect(insert("d", 4, "hl:0xa|hl:0xb")).rejects.toThrow();
  });
});
