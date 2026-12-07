-- PNL PREDICT, second file (applied after 2026-12-05-zz-predict.sql). Additive and
-- re-runnable: one new table, new nullable columns, new indexes; nothing dropped, nothing rewritten. Each table has its
-- own `BEGIN; … COMMIT;`, so no transaction holds ACCESS EXCLUSIVE on one table while it locks the next.
--
-- 1. The operator's audit ("Operator": every action audited; src/lib/predict/operator.ts). Predict writes no pass
--    table, so its operator keeps its own record beside PassOperatorAction rather than in it.
-- 2. The lasting rations on the fund wallet's SOL and test dollars (src/lib/predict/trade.ts and fund.ts): who asked (hashed caller and network, never an address) and the account
--    rent PNL pays for a pick, counted from these rows.
BEGIN;
CREATE TABLE IF NOT EXISTS "PredictOperatorAction" (
  "id" TEXT NOT NULL,
  "tool" TEXT NOT NULL CHECK (length("tool") BETWEEN 1 AND 40),
  "target" TEXT NOT NULL CHECK (length("target") BETWEEN 1 AND 200),
  "actorFingerprint" TEXT NOT NULL CHECK (length("actorFingerprint") BETWEEN 1 AND 128),
  "digest" TEXT NOT NULL CHECK ("digest" ~ '^[a-f0-9]{64}$'),
  "ticket" TEXT NOT NULL CHECK (length("ticket") BETWEEN 3 AND 120),
  "before" JSONB NOT NULL CHECK (jsonb_typeof("before") = 'object'),
  "after" JSONB NOT NULL CHECK (jsonb_typeof("after") = 'object'),
  "chainEvidence" JSONB NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PredictOperatorAction_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PredictOperatorAction_tool_target_digest_key" ON "PredictOperatorAction" ("tool", "target", "digest");
CREATE INDEX IF NOT EXISTS "PredictOperatorAction_target_createdAt_idx" ON "PredictOperatorAction" ("target", "createdAt");
COMMIT;

BEGIN;
ALTER TABLE "PredictTrade" ADD COLUMN IF NOT EXISTS "callerHash" TEXT;
ALTER TABLE "PredictTrade" ADD COLUMN IF NOT EXISTS "networkHash" TEXT;
ALTER TABLE "PredictTrade" ADD COLUMN IF NOT EXISTS "rentLamports" BIGINT;
CREATE INDEX IF NOT EXISTS "PredictTrade_callerHash_createdAt_idx" ON "PredictTrade" ("callerHash", "createdAt");
CREATE INDEX IF NOT EXISTS "PredictTrade_networkHash_createdAt_idx" ON "PredictTrade" ("networkHash", "createdAt");
-- 3. The worker's sweep takes the trade it looked at longest ago first (src/lib/predict/worker.ts: a trade it cannot
--    settle or book yet must never keep the others waiting).
ALTER TABLE "PredictTrade" ADD COLUMN IF NOT EXISTS "checkedAt" TIMESTAMPTZ(3);
CREATE INDEX IF NOT EXISTS "PredictTrade_state_checkedAt_idx" ON "PredictTrade" ("state", "checkedAt");
-- 5. The operator's report (src/lib/predict/report.ts): a wallet counts as an account
--    only when it traded while signed in to PNL as that same wallet. True when the build came with a PNL session for
--    the wallet it builds for; nothing else about the session is kept.
ALTER TABLE "PredictTrade" ADD COLUMN IF NOT EXISTS "signedIn" BOOLEAN NOT NULL DEFAULT false;
COMMIT;

BEGIN;
ALTER TABLE "PredictFunding" ADD COLUMN IF NOT EXISTS "networkHash" TEXT;
CREATE INDEX IF NOT EXISTS "PredictFunding_networkHash_createdAt_idx" ON "PredictFunding" ("networkHash", "createdAt");
COMMIT;

-- 4. The worker's discovery (src/lib/predict/discover.ts): every trade the chain finalized on a market's account,
--    including those PNL's routes never saw, up to this signature, was looked at; it asks the longest unswept first.
BEGIN;
ALTER TABLE "PredictMarket" ADD COLUMN IF NOT EXISTS "sweptSignature" TEXT;
ALTER TABLE "PredictMarket" ADD COLUMN IF NOT EXISTS "sweptAt" TIMESTAMPTZ(3);
--    A market with more new signatures than one pass lists: where the last page listed began, so the next pass
--    lists from there down to the cursor instead of starting at the top again (never a jump over unread ones).
ALTER TABLE "PredictMarket" ADD COLUMN IF NOT EXISTS "sweptBefore" TEXT;
COMMIT;
