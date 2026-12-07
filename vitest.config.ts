import path from "node:path";
import { fileURLToPath } from "node:url";

import { defineConfig } from "vitest/config";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export default defineConfig({
  // Vite's cache stays inside this folder, never inside node_modules.
  cacheDir: path.resolve(__dirname, ".vitest-cache"),
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
      // `server-only` throws on import outside a React Server Component; server modules are unit-tested here.
      "server-only": path.resolve(__dirname, "src/test/server-only-stub.ts"),
    },
  },
  test: {
    // `*.test.ts` are unit tests; `*.pg.test.ts` run the same way against PGlite, an in-memory Postgres (no database
    // is touched). The reference code under reference/ is not collected.
    include: ["src/**/*.test.ts"],
    environment: "node",
    maxWorkers: 2,
    testTimeout: 30_000,
    hookTimeout: 30_000,
    server: {
      deps: {
        // The PREDICT SDK is ESM over a CommonJS Anchor (`import { BN }`), which Node's own loader refuses: inlined.
        inline: [/node_modules[\\/]@pm-amm[\\/]/],
      },
    },
  },
});
