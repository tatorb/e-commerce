-- Las fotos del canal que la app reconoció como una foto corregida comparando
-- las imágenes, y lo que ya se comparó para no volver a bajarlas.
ALTER TABLE "channel_copies" ADD COLUMN "photoFound" JSONB NOT NULL DEFAULT '[]';
ALTER TABLE "channel_copies" ADD COLUMN "photoCheckedKey" TEXT;
