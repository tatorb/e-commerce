-- El rango de precios que el canal informó en la invitación a la campaña: una vez adentro, el canal deja de informarlo.
ALTER TABLE "promotion_slot_items" ADD COLUMN "inviteMinPrice" DECIMAL(14,2);
ALTER TABLE "promotion_slot_items" ADD COLUMN "inviteMaxPrice" DECIMAL(14,2);
