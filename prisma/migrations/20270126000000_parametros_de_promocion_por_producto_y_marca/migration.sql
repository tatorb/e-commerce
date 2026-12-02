-- Parámetros de promoción en tres niveles (cuenta, marca y producto) y la confirmación de los descuentos grandes.
ALTER TABLE "promotion_settings" ADD COLUMN "params" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "product_promotions" ADD COLUMN "params" JSONB NOT NULL DEFAULT '{}';
ALTER TABLE "promotion_slot_items" ADD COLUMN "confirmNeeded" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "promotion_slot_items" ADD COLUMN "confirmedPrice" DECIMAL(14,2);

CREATE TABLE "promotion_brand_params" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "brandKey" TEXT NOT NULL,
    "brand" TEXT NOT NULL,
    "params" JSONB NOT NULL DEFAULT '{}',
    "updatedById" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "promotion_brand_params_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "promotion_brand_params_accountId_brandKey_key" ON "promotion_brand_params"("accountId", "brandKey");

ALTER TABLE "promotion_brand_params" ADD CONSTRAINT "promotion_brand_params_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
