-- Cuántas fotos acepta el canal en una publicación de cada categoría, leído de la API de categorías.
CREATE TABLE "channel_category_limits" (
    "kind" "ChannelKind" NOT NULL,
    "categoryId" TEXT NOT NULL,
    "maxPictures" INTEGER,
    "fetchedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "channel_category_limits_pkey" PRIMARY KEY ("kind","categoryId")
);
