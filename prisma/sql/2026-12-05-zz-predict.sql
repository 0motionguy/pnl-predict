-- PNL PREDICT (src/lib/predict). Devnet test funds only.
-- Nine new tables, additive, re-runnable (IF NOT EXISTS everywhere), no change to any existing table.
-- Names follow Prisma's own (Model_pkey, Model_field_key, Model_a_b_idx) so Prisma finds nothing left to change after it.
-- Nothing here is written to ReferralCredit, ReferralBinding or any pass table.

CREATE TABLE IF NOT EXISTS "PredictMarket" (
  "id" TEXT NOT NULL,
  "slug" TEXT NOT NULL,
  "category" TEXT NOT NULL,
  "template" TEXT NOT NULL,
  "round" BOOLEAN NOT NULL DEFAULT false,
  "question" TEXT NOT NULL,
  "yesLabel" TEXT NOT NULL,
  "noLabel" TEXT NOT NULL,
  "subjects" JSONB NOT NULL,
  "rules" JSONB NOT NULL,
  "beneficiaries" JSONB NOT NULL,
  "instrument" TEXT,
  "opensAt" TIMESTAMPTZ(3) NOT NULL,
  "closesAt" TIMESTAMPTZ(3) NOT NULL,
  "measureFrom" TIMESTAMPTZ(3) NOT NULL,
  "observesAt" TIMESTAMPTZ(3) NOT NULL,
  "resolvesAfter" TIMESTAMPTZ(3) NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'draft',
  "engineMarketId" BIGINT NOT NULL,
  "marketAddress" TEXT NOT NULL,
  "yesMint" TEXT,
  "noMint" TEXT,
  "authority" TEXT NOT NULL,
  "seedMicro" BIGINT NOT NULL,
  "initialPriceBps" INTEGER NOT NULL,
  "createSignature" TEXT,
  "createTransactionBase64" TEXT,
  "createLastValidBlockHeight" BIGINT,
  "pairKey" TEXT,
  "slotStart" TIMESTAMPTZ(3),
  "priceYes" DOUBLE PRECISION,
  "priceReadAt" TIMESTAMPTZ(3),
  "seedReclaimSignature" TEXT,
  "seedReclaimedAt" TIMESTAMPTZ(3),
  "createdBy" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  CONSTRAINT "PredictMarket_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PredictMarket_slug_key" ON "PredictMarket" ("slug");
CREATE UNIQUE INDEX IF NOT EXISTS "PredictMarket_engineMarketId_key" ON "PredictMarket" ("engineMarketId");
CREATE UNIQUE INDEX IF NOT EXISTS "PredictMarket_marketAddress_key" ON "PredictMarket" ("marketAddress");
CREATE UNIQUE INDEX IF NOT EXISTS "PredictMarket_createSignature_key" ON "PredictMarket" ("createSignature");
CREATE UNIQUE INDEX IF NOT EXISTS "PredictMarket_pairKey_slotStart_key" ON "PredictMarket" ("pairKey", "slotStart");
CREATE INDEX IF NOT EXISTS "PredictMarket_status_closesAt_idx" ON "PredictMarket" ("status", "closesAt");

CREATE TABLE IF NOT EXISTS "PredictEvidence" (
  "id" TEXT NOT NULL,
  "marketId" TEXT NOT NULL,
  "subject" TEXT NOT NULL,
  "observation" TEXT NOT NULL,
  "role" TEXT NOT NULL,
  "sourceAt" TIMESTAMPTZ(3) NOT NULL,
  "readAt" TIMESTAMPTZ(3) NOT NULL,
  "value" TEXT NOT NULL,
  "sha256" TEXT NOT NULL,
  "rawText" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PredictEvidence_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PredictEvidence_marketId_subject_observation_key" ON "PredictEvidence" ("marketId", "subject", "observation");

CREATE TABLE IF NOT EXISTS "PredictDecision" (
  "marketId" TEXT NOT NULL,
  "side" TEXT NOT NULL,
  "evidenceVersion" INTEGER NOT NULL,
  "values" JSONB NOT NULL,
  "decidedBy" TEXT NOT NULL,
  "decidedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "resolveSignature" TEXT,
  "resolveTransactionBase64" TEXT,
  "resolveLastValidBlockHeight" BIGINT,
  "resolvedAt" TIMESTAMPTZ(3),
  CONSTRAINT "PredictDecision_pkey" PRIMARY KEY ("marketId")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PredictDecision_resolveSignature_key" ON "PredictDecision" ("resolveSignature");

CREATE TABLE IF NOT EXISTS "PredictTrade" (
  "id" TEXT NOT NULL,
  "marketId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "wallet" TEXT NOT NULL,
  "walletKind" TEXT NOT NULL,
  "side" TEXT,
  "amountInMicro" BIGINT,
  "minOutMicro" BIGINT,
  "messageHash" TEXT,
  "signature" TEXT,
  "state" TEXT NOT NULL DEFAULT 'built',
  "source" TEXT NOT NULL DEFAULT 'relay',
  "refCode" TEXT,
  "lastValidBlockHeight" BIGINT,
  "tokensOutMicro" BIGINT,
  "usdcInMicro" BIGINT,
  "creatorReceiptMicro" BIGINT,
  "claimPaidMicro" BIGINT,
  "slot" BIGINT,
  "blockTime" TIMESTAMPTZ(3),
  "errorDetail" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sentAt" TIMESTAMPTZ(3),
  "bookedAt" TIMESTAMPTZ(3),
  CONSTRAINT "PredictTrade_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PredictTrade_messageHash_key" ON "PredictTrade" ("messageHash");
CREATE UNIQUE INDEX IF NOT EXISTS "PredictTrade_signature_key" ON "PredictTrade" ("signature");
CREATE INDEX IF NOT EXISTS "PredictTrade_marketId_state_idx" ON "PredictTrade" ("marketId", "state");
CREATE INDEX IF NOT EXISTS "PredictTrade_wallet_marketId_idx" ON "PredictTrade" ("wallet", "marketId");
CREATE INDEX IF NOT EXISTS "PredictTrade_state_createdAt_idx" ON "PredictTrade" ("state", "createdAt");

CREATE TABLE IF NOT EXISTS "PredictAccrual" (
  "id" TEXT NOT NULL,
  "tradeId" TEXT NOT NULL,
  "marketId" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "beneficiary" TEXT NOT NULL,
  "amountMicro" BIGINT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'held',
  "payoutId" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PredictAccrual_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PredictAccrual_tradeId_kind_beneficiary_key" ON "PredictAccrual" ("tradeId", "kind", "beneficiary");
CREATE INDEX IF NOT EXISTS "PredictAccrual_beneficiary_status_idx" ON "PredictAccrual" ("beneficiary", "status");

CREATE TABLE IF NOT EXISTS "PredictPayout" (
  "id" TEXT NOT NULL,
  "beneficiary" TEXT NOT NULL,
  "kind" TEXT NOT NULL,
  "wallet" TEXT NOT NULL,
  "amountMicro" BIGINT NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "signature" TEXT,
  "transactionBase64" TEXT,
  "lastValidBlockHeight" BIGINT,
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "errorDetail" TEXT,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updatedAt" TIMESTAMPTZ(3) NOT NULL,
  "paidAt" TIMESTAMPTZ(3),
  CONSTRAINT "PredictPayout_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "PredictPayout_signature_key" ON "PredictPayout" ("signature");
CREATE INDEX IF NOT EXISTS "PredictPayout_status_createdAt_idx" ON "PredictPayout" ("status", "createdAt");

CREATE TABLE IF NOT EXISTS "PredictFunding" (
  "id" TEXT NOT NULL,
  "wallet" TEXT NOT NULL,
  "walletKind" TEXT NOT NULL,
  "callerHash" TEXT NOT NULL,
  "source" TEXT NOT NULL,
  "amountMicro" BIGINT NOT NULL,
  "signature" TEXT,
  "state" TEXT NOT NULL,
  "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PredictFunding_pkey" PRIMARY KEY ("id")
);
CREATE INDEX IF NOT EXISTS "PredictFunding_wallet_createdAt_idx" ON "PredictFunding" ("wallet", "createdAt");
CREATE INDEX IF NOT EXISTS "PredictFunding_callerHash_createdAt_idx" ON "PredictFunding" ("callerHash", "createdAt");
CREATE INDEX IF NOT EXISTS "PredictFunding_createdAt_idx" ON "PredictFunding" ("createdAt");

CREATE TABLE IF NOT EXISTS "PredictReferral" (
  "wallet" TEXT NOT NULL,
  "code" TEXT NOT NULL,
  "tradeId" TEXT NOT NULL,
  "boundAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "PredictReferral_pkey" PRIMARY KEY ("wallet")
);
CREATE INDEX IF NOT EXISTS "PredictReferral_code_idx" ON "PredictReferral" ("code");

CREATE TABLE IF NOT EXISTS "PredictPrice" (
  "marketId" TEXT NOT NULL,
  "at" TIMESTAMPTZ(3) NOT NULL,
  "yes" DOUBLE PRECISION NOT NULL,
  CONSTRAINT "PredictPrice_pkey" PRIMARY KEY ("marketId", "at")
);
