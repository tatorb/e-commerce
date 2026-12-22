-- Una lectura de competencia que hace la extensión de Chrome desde el navegador de la persona: qué buscar,
-- lo que ya leyó y el resultado, con el mismo formato que search_channel_competitors.
CREATE TABLE "competitor_reads" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "createdById" TEXT,
    "status" TEXT NOT NULL DEFAULT 'PENDING',
    "state" JSONB NOT NULL,
    "result" JSONB,
    "stoppedWhy" TEXT,
    "pagesRead" INTEGER NOT NULL DEFAULT 0,
    "lastStepAt" TIMESTAMP(3),
    "finishedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "competitor_reads_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "competitor_reads_accountId_status_createdAt_idx" ON "competitor_reads"("accountId", "status", "createdAt");
