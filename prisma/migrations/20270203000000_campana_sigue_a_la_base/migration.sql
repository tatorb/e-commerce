-- Por qué una franja de campaña busca la rentabilidad que busca (competencia, receta o piso) y si no puede entrar dejando menos.
ALTER TABLE "promotion_slots" ADD COLUMN "targetWhy" TEXT;
ALTER TABLE "promotion_slots" ADD COLUMN "strict" BOOLEAN NOT NULL DEFAULT false;
