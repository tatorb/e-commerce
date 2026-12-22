-- El stock de Insur por marca: los artículos y los productos que Insur tiene con stock en Córdoba o Santa Fe,
-- estén o no en la app, como los leyó la extensión en una corrida. Sin precios, costos ni cantidades.
CREATE TABLE "insur_stock_brands" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "runId" TEXT NOT NULL,
    "brand" TEXT NOT NULL,
    "brandKey" TEXT NOT NULL,
    "articles" INTEGER NOT NULL DEFAULT 0,
    "products" INTEGER NOT NULL DEFAULT 0,
    "codes" JSONB NOT NULL DEFAULT '[]',
    "readAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "insur_stock_brands_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "insur_stock_brands_runId_brandKey_key" ON "insur_stock_brands"("runId", "brandKey");
CREATE INDEX "insur_stock_brands_accountId_readAt_idx" ON "insur_stock_brands"("accountId", "readAt");
ALTER TABLE "insur_stock_brands" ADD CONSTRAINT "insur_stock_brands_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "insur_stock_brands" ADD CONSTRAINT "insur_stock_brands_runId_fkey" FOREIGN KEY ("runId") REFERENCES "insur_sync_runs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
