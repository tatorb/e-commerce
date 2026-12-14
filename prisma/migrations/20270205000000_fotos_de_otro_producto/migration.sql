-- Fotos copiadas de otro producto: de qué foto salió cada copia, para no repetirla,
-- y el aviso en el registro de la publicación de destino.
ALTER TABLE "photo_edits" ADD COLUMN "copiedFromId" TEXT;
CREATE INDEX "photo_edits_productId_copiedFromId_idx" ON "photo_edits"("productId", "copiedFromId");
ALTER TYPE "SyncChangeKind" ADD VALUE 'COPIED_FROM_PRODUCT';
ALTER TYPE "SyncChangeKind" ADD VALUE 'MOVED_FROM_PRODUCT';
