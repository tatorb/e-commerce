-- Una subida de foto por link de un solo uso: quien tiene el link puede mandar una imagen que queda como foto del producto.
CREATE TABLE "photo_uploads" (
    "id" TEXT NOT NULL,
    "tokenHash" TEXT NOT NULL,
    "accountId" TEXT NOT NULL,
    "productId" TEXT NOT NULL,
    "publicationId" TEXT NOT NULL,
    "fileName" TEXT NOT NULL,
    "shootStepId" TEXT,
    "createdById" TEXT,
    "expiresAt" TIMESTAMP(3) NOT NULL,
    "sessionUrl" TEXT,
    "total" INTEGER,
    "type" TEXT,
    "width" INTEGER,
    "height" INTEGER,
    "received" INTEGER NOT NULL DEFAULT 0,
    "claimedAt" TIMESTAMP(3),
    "usedAt" TIMESTAMP(3),
    "photoEditId" TEXT,
    "size" INTEGER,
    "lastError" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "photo_uploads_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "photo_uploads_tokenHash_key" ON "photo_uploads"("tokenHash");
CREATE INDEX "photo_uploads_accountId_createdAt_idx" ON "photo_uploads"("accountId", "createdAt");
