-- Los datos de catálogo que se borraron a propósito en cada publicación: si el canal los vuelve a poner, la app no los copia.
ALTER TABLE "publications" ADD COLUMN "removedAttributes" JSONB NOT NULL DEFAULT '[]';
