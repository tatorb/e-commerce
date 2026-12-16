-- Un cruce con Insur pedido por el código del artículo, cuando el artículo todavía no
-- llegó a la app: la corrida siguiente de la extensión lo busca y lo deja confirmado.
CREATE TABLE "insur_link_requests" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "code" TEXT NOT NULL,
    "codeKey" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "key" TEXT NOT NULL,
    "requestedById" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "insur_link_requests_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "insur_link_requests_accountId_codeKey_key" ON "insur_link_requests"("accountId", "codeKey");
ALTER TABLE "insur_link_requests" ADD CONSTRAINT "insur_link_requests_accountId_fkey" FOREIGN KEY ("accountId") REFERENCES "accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "insur_link_requests" ADD CONSTRAINT "insur_link_requests_productId_fkey" FOREIGN KEY ("productId") REFERENCES "products"("id") ON DELETE CASCADE ON UPDATE CASCADE;
