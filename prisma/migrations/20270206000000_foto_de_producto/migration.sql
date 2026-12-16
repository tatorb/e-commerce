-- Paso "Foto de producto": en el protocolo de un combo, trae la foto de un paso del
-- protocolo de los productos que lo forman. El archivo de origen de cada copia,
-- para saber cuándo la foto del producto se rehízo.
ALTER TYPE "ShootKind" ADD VALUE 'PRODUCT';
ALTER TABLE "shoot_steps" ADD COLUMN "sourceStepId" TEXT;
ALTER TABLE "shoot_steps" ADD CONSTRAINT "shoot_steps_sourceStepId_fkey" FOREIGN KEY ("sourceStepId") REFERENCES "shoot_steps"("id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "shoot_steps_sourceStepId_idx" ON "shoot_steps"("sourceStepId");
ALTER TABLE "photo_edits" ADD COLUMN "copiedFromFile" TEXT;
