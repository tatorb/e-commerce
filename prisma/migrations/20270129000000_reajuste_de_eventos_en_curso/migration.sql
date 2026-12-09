-- El precio nuevo de una forma de cobro que ya está adentro de una campaña y espera que la app lo mande al canal.
ALTER TABLE "promotion_slot_items" ADD COLUMN "repriceTo" DECIMAL(14,2);
