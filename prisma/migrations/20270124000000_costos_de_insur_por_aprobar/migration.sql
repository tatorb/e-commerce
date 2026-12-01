-- El costo de Insur que quedó esperando que alguien lo apruebe, y por qué.
ALTER TABLE "insur_article_links" ADD COLUMN "pendingCost" DECIMAL(14,2);
ALTER TABLE "insur_article_links" ADD COLUMN "pendingNote" TEXT;
