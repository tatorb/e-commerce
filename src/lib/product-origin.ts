import type { PrismaClient } from '@/generated/prisma/client';

// De dónde salió cada producto de la cuenta: si alguna de sus publicaciones ya
// estaba en el canal cuando se trajo a la app, es importado del canal; si todas
// las que tiene en el canal las creó la app (en el Registro, "Publicación · Se
// creó en el canal"), es creado en la app. Las publicaciones Sin publicar no
// cuentan: todavía no están en el canal. Recibe la base por parámetro.

type Db = PrismaClient;

export const PRODUCT_ORIGINS = ['importado del canal', 'creado en la app'] as const;
export type ProductOrigin = (typeof PRODUCT_ORIGINS)[number];

/** El origen de cada producto de la cuenta que tiene alguna publicación. */
export async function productOrigins(db: Db, accountId: string): Promise<Map<string, ProductOrigin>> {
  const [publications, created] = await Promise.all([
    db.publication.findMany({ where: { product: { accountId } }, select: { id: true, productId: true, externalId: true } }),
    db.channelSyncChange.findMany({ where: { field: 'publication', kind: 'CREATED', publication: { product: { accountId } } }, select: { publicationId: true }, distinct: ['publicationId'] }),
  ]);
  const byApp = new Set(created.map((c) => c.publicationId));
  const out = new Map<string, ProductOrigin>();
  for (const p of publications) {
    const fromChannel = p.externalId !== null && !byApp.has(p.id);
    if (fromChannel) out.set(p.productId, 'importado del canal');
    else if (!out.has(p.productId)) out.set(p.productId, 'creado en la app');
  }
  return out;
}
