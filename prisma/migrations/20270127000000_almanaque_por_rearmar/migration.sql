-- Marca de que el almanaque de un producto quedó por rearmar: cambió su precio en el canal o los parámetros de su marca.
ALTER TABLE "product_promotions" ADD COLUMN "replanAt" TIMESTAMP(3);
