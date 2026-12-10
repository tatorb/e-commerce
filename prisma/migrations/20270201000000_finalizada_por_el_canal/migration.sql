-- Las publicaciones que el canal finalizó por sus políticas, y el motivo de la moderación.
ALTER TABLE "channel_copies" ADD COLUMN "closedByChannel" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "channel_copies" ADD COLUMN "moderationReason" TEXT;
