import path from "node:path";

import { defineConfig, env } from "prisma/config";

// `prisma generate` needs no database. Commands that do (db execute, studio) read DATABASE_URL from the environment.
const databaseUrl = process.env.DATABASE_URL ? { url: env("DATABASE_URL") } : undefined;

export default defineConfig({
  schema: path.join("prisma", "schema.prisma"),
  ...(databaseUrl ? { datasource: databaseUrl } : {}),
});
