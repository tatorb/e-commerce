-- El HTML de algunas páginas que mandó la extensión en una lectura de competencia: para entender qué leyó la app
-- y armar pruebas cuando un lector falla. Se guardan pocas por lectura y se borran solas.
CREATE TABLE "competitor_read_pages" (
    "id" TEXT NOT NULL,
    "readId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "url" TEXT,
    "note" TEXT,
    "html" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "competitor_read_pages_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "competitor_read_pages_readId_key_key" ON "competitor_read_pages"("readId", "key");
CREATE INDEX "competitor_read_pages_createdAt_idx" ON "competitor_read_pages"("createdAt");
ALTER TABLE "competitor_read_pages" ADD CONSTRAINT "competitor_read_pages_readId_fkey" FOREIGN KEY ("readId") REFERENCES "competitor_reads"("id") ON DELETE CASCADE ON UPDATE CASCADE;
