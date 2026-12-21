-- Los intentos de finalizar una publicación que quedó pendiente: cuántos van, cuándo fue el último,
-- qué respondió el canal, y si ya no se reintenta porque hay que hacerlo a mano en el panel del canal.
ALTER TABLE "publications" ADD COLUMN "closeTries" INTEGER NOT NULL DEFAULT 0;
ALTER TABLE "publications" ADD COLUMN "closeLastTryAt" TIMESTAMP(3);
ALTER TABLE "publications" ADD COLUMN "closeLastError" TEXT;
ALTER TABLE "publications" ADD COLUMN "closeManual" BOOLEAN NOT NULL DEFAULT false;
