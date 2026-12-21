-- Los datos de catálogo que cambian con la medida, cargados antes de que exista la publicación de cada medida:
-- quedan en el producto, por medida de la ficha, y pasan a cada publicación cuando se crea.
ALTER TABLE "products" ADD COLUMN "catalogByMeasure" JSONB;
