import type { ChannelKind } from '@/generated/prisma/enums';
import type { PrismaClient } from '@/generated/prisma/client';
import { getChannelAdapter } from '@/channels';
import { resolveCatalog } from '@/domain/catalog-data';
import { parseMedia } from '@/domain/media';
import { withAccessToken } from '@/lib/connections';

// Cuántas fotos acepta el canal en una publicación de cada categoría. Se lee de
// la API de categorías del canal la primera vez que hace falta, con la llave de
// la tienda, y queda guardado. Si no se puede leer, no frena nada: se sigue sin
// el límite y se vuelve a probar más tarde. Recibe la base por parámetro para
// poder probarlo.

type Db = PrismaClient;

// Lo guardado vale un mes: el canal casi nunca lo cambia.
const FRESH_MS = 30 * 24 * 3_600_000;
// Si no se pudo leer, no se vuelve a probar antes de este tiempo.
const RETRY_MS = 3_600_000;
const triedAt = new Map<string, number>();

/** Para las pruebas: olvida lo que se intentó leer. */
export const forgetCategoryLimits = () => triedAt.clear();

/** El máximo de fotos de esa categoría. Null: no se sabe, o el canal no pone uno. */
export async function maxPicturesOf(db: Db, args: { storeId: string; kind: ChannelKind; categoryId: string | null | undefined; now?: Date }): Promise<number | null> {
  const code = args.categoryId?.trim().toUpperCase();
  if (!code) return null;
  const now = args.now ?? new Date();
  const saved = await db.channelCategoryLimit.findUnique({ where: { kind_categoryId: { kind: args.kind, categoryId: code } } });
  if (saved && now.getTime() - saved.fetchedAt.getTime() < FRESH_MS) return saved.maxPictures;
  const read = getChannelAdapter(args.kind).catalog?.fetchPictureLimit;
  if (!read) return saved?.maxPictures ?? null;
  const key = `${args.kind}:${code}`;
  const tried = triedAt.get(key);
  if (tried && now.getTime() - tried < RETRY_MS) return saved?.maxPictures ?? null;
  triedAt.set(key, now.getTime());
  let max: number | null;
  try {
    max = await withAccessToken(db, args.storeId, (token) => read(code, token));
  } catch (e) {
    console.error('No se pudo leer el máximo de fotos de la categoría del canal', e instanceof Error ? e.message : e);
    return saved?.maxPictures ?? null;
  }
  await db.channelCategoryLimit.upsert({ where: { kind_categoryId: { kind: args.kind, categoryId: code } }, create: { kind: args.kind, categoryId: code, maxPictures: max, fetchedAt: now }, update: { maxPictures: max, fetchedAt: now } });
  return max;
}

const fotos = (n: number) => (n === 1 ? '1 foto' : `${n} fotos`);

/** El aviso de una galería que se pasa del máximo. Null si entra, o si no se sabe el máximo. */
export function overPictureLimit(max: number | null, count: number): string | null {
  return max !== null && count > max ? `La categoría acepta ${fotos(max)} y tiene ${count}` : null;
}

/**
 * De esas publicaciones, las que tienen más fotos elegidas que las que acepta su categoría en el canal: la categoría
 * que tienen allá si ya están publicadas, y si no la de la app. Las que siguen a las fotos del canal no cuentan.
 */
export async function picturesOverLimit(db: Db, publicationIds: string[]): Promise<Map<string, { max: number; count: number; categoryId: string; text: string }>> {
  const out = new Map<string, { max: number; count: number; categoryId: string; text: string }>();
  if (publicationIds.length === 0) return out;
  const pubs = await db.publication.findMany({
    where: { id: { in: publicationIds } },
    select: { id: true, media: true, channelCategory: true, storeId: true, store: { select: { channel: { select: { kind: true, name: true } } } }, channelCopy: { select: { categoryId: true, missingSince: true } }, product: { select: { productType: true } } },
  });
  const limits = new Map<string, number | null>();
  for (const p of pubs) {
    const count = parseMedia(p.media)?.length ?? 0;
    if (count === 0) continue;
    const kind = p.store.channel.kind;
    const catalog = getChannelAdapter(kind, p.store.channel.name).catalog;
    const inChannel = p.channelCopy && !p.channelCopy.missingSince ? p.channelCopy.categoryId : null;
    const categoryId = inChannel ?? (catalog ? (resolveCatalog(catalog, p.product.productType?.trim() || null, p.channelCategory).category?.id ?? null) : null);
    if (!categoryId) continue;
    const key = `${kind}:${categoryId}`;
    if (!limits.has(key)) limits.set(key, await maxPicturesOf(db, { storeId: p.storeId, kind, categoryId }));
    const max = limits.get(key) ?? null;
    const text = overPictureLimit(max, count);
    if (text && max !== null) out.set(p.id, { max, count, categoryId, text });
  }
  return out;
}
