-- Un combo de una sola pieza hereda la ficha técnica de su pieza. Lo que el combo
-- cambia de esa ficha (un dato distinto o uno que no lleva) se guarda acá y se
-- aplica encima cada vez que la hereda: [{ name, value }], con value null si no lo lleva.
ALTER TABLE "products" ADD COLUMN "specOverrides" JSONB NOT NULL DEFAULT '[]';
