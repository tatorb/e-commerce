-- Una publicación de la app que nunca se publicó en el canal y ya no va: queda archivada, fuera de su familia.
ALTER TABLE "publications" ADD COLUMN "archivedAt" TIMESTAMP(3);
ALTER TABLE "publications" ADD COLUMN "archivedWhy" TEXT;
ALTER TYPE "SyncChangeKind" ADD VALUE 'ARCHIVED';
