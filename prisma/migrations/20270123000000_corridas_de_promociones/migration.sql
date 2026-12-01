-- Cada corrida automática de promociones, haya hecho algo o no.
CREATE TABLE "promotion_runs" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),
    "trigger" TEXT NOT NULL,
    "paused" BOOLEAN NOT NULL DEFAULT false,
    "due" INTEGER NOT NULL DEFAULT 0,
    "applied" INTEGER NOT NULL DEFAULT 0,
    "failed" INTEGER NOT NULL DEFAULT 0,
    "skipped" INTEGER NOT NULL DEFAULT 0,
    "remaining" INTEGER NOT NULL DEFAULT 0,
    "swept" INTEGER NOT NULL DEFAULT 0,
    "planned" INTEGER NOT NULL DEFAULT 0,
    "measured" INTEGER NOT NULL DEFAULT 0,
    "note" TEXT,

    CONSTRAINT "promotion_runs_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "promotion_runs_accountId_startedAt_idx" ON "promotion_runs"("accountId", "startedAt");

ALTER TABLE "promotion_runs" ADD CONSTRAINT "promotion_runs_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
