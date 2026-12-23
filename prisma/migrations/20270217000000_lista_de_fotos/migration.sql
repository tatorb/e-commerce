-- La lista de fotos: la cola de productos y medidas que hay que fotografiar, en orden.
CREATE TABLE "photo_list_items" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "variantKey" TEXT,
    "variantLabel" TEXT,
    "protocolId" TEXT,
    "position" INTEGER NOT NULL DEFAULT 0,
    "addedById" TEXT,
    "addedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedById" TEXT,
    "finishedAt" TIMESTAMP(3),
    "finishedByHand" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "photo_list_items_pkey" PRIMARY KEY ("id")
);
CREATE INDEX "photo_list_items_accountId_position_idx" ON "photo_list_items"("accountId", "position");
CREATE INDEX "photo_list_items_productId_idx" ON "photo_list_items"("productId");
ALTER TABLE "photo_list_items" ADD CONSTRAINT "photo_list_items_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "photo_list_items" ADD CONSTRAINT "photo_list_items_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "photo_list_items" ADD CONSTRAINT "photo_list_items_protocolId_fkey" FOREIGN KEY ("protocolId") REFERENCES "shoot_protocols"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "photo_list_items" ADD CONSTRAINT "photo_list_items_addedById_fkey" FOREIGN KEY ("addedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "photo_list_items" ADD CONSTRAINT "photo_list_items_finishedById_fkey" FOREIGN KEY ("finishedById") REFERENCES "users"("id") ON DELETE SET NULL ON UPDATE CASCADE;
