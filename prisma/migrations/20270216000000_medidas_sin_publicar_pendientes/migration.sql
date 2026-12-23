-- Las medidas que quedan sin publicar a propósito cuando su familia se marca como corregida.
ALTER TABLE "publications" ADD COLUMN "publishHeldAt" TIMESTAMP(3);
ALTER TABLE "publications" ADD COLUMN "publishHeldWhy" TEXT;
ALTER TABLE "publications" ADD COLUMN "publishHeldTaskId" TEXT;
