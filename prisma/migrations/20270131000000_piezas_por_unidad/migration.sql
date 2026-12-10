-- Las piezas en tres niveles: cuántas trae una unidad del producto, y cuántas vende cada competidor.
ALTER TABLE "products" ADD COLUMN "piecesPerUnit" INTEGER;
ALTER TABLE "competitor_listings" ADD COLUMN "pieces" INTEGER;
