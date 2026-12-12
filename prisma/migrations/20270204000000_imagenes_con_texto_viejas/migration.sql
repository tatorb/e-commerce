-- Las versiones anteriores de las imágenes con texto y de las tablas del Drive de cada producto, con su huella,
-- y cuáles de las fotos del canal de cada publicación son una de esas versiones viejas.
CREATE TABLE "text_image_versions" (
    "id" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "fileId" TEXT NOT NULL,
    "name" TEXT,
    "print" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "text_image_versions_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "text_image_versions_productId_fileId_key" ON "text_image_versions"("productId", "fileId");
ALTER TABLE "text_image_versions" ADD CONSTRAINT "text_image_versions_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "channel_copies" ADD COLUMN "oldTexts" JSONB;
ALTER TABLE "channel_copies" ADD COLUMN "oldTextsKey" TEXT;
