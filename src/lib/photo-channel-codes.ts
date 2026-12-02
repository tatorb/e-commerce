import { Prisma, type PrismaClient } from '@/generated/prisma/client';
import { channelPhotos, type PhotoRef } from '@/domain/media';
import { LAST_PHOTO_STEP } from '@/domain/photo-steps';
import { measuresOf, photoOriginsOf, soleMeasureOf } from '@/lib/media';
import { readStored } from '@/lib/stored-files';

// Cuál de las fotos del canal es cada foto corregida del paso Fotos. Las que
// sube la app ya se saben (photoOrigins). Las que se subieron por otro camino
// se reconocen comparando las imágenes: el código del canal queda guardado en
// photoOrigins, con su marca en photoFound, y lo ya comparado no se vuelve a
// comparar hasta que cambien las fotos del canal o las corregidas.

type Db = PrismaClient;

/** Huella de la imagen: 24 × 24 grises sobre blanco, y su proporción. */
type Print = { grey: Uint8Array; ratio: number };

const SIDE = 24;
// Diferencia media de gris (de 0 a 255) para que sea la misma imagen.
export const SAME_MAX = 6;
// Cuánto mejor tiene que ser que la segunda corregida más parecida, para no confundir dos tomas casi iguales.
export const MARGIN = 4;
// Las fotos del canal que se comparan por publicación, como mucho.
const MAX_CANDIDATES = 20;

async function printOf(data: Uint8Array): Promise<Print | null> {
  const sharp = (await import('sharp')).default;
  try {
    const img = sharp(Buffer.from(data)).rotate();
    const meta = await img.metadata();
    const grey = await img.flatten({ background: '#ffffff' }).grayscale().resize(SIDE, SIDE, { fit: 'fill' }).raw().toBuffer();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    if (!w || !h) return null;
    return { grey: new Uint8Array(grey), ratio: w / h };
  } catch {
    return null;
  }
}

function distance(a: Print, b: Print): number {
  // Otra proporción: no es la misma foto.
  if (Math.abs(a.ratio - b.ratio) / Math.max(a.ratio, b.ratio) > 0.04) return 255;
  let d = 0;
  for (let i = 0; i < a.grey.length; i++) d += Math.abs(a.grey[i] - b.grey[i]);
  return d / a.grey.length;
}

export type PhotoLoaders = {
  // La foto corregida, por dónde está guardada.
  edit: (ref: string) => Promise<Uint8Array | null>;
  // Una foto del canal, por su link.
  photo: (url: string) => Promise<Uint8Array | null>;
};

const defaultLoaders = (db: Db): PhotoLoaders => ({
  edit: async (ref) => {
    const res = await readStored(db, ref);
    return res ? new Uint8Array(await res.arrayBuffer()) : null;
  },
  photo: async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    return new Uint8Array(await res.arrayBuffer());
  },
});

type Edit = { id: string; variantKey: string | null; file: string; version: string };

/** Las fotos del paso Fotos que ya pueden ir al canal, con el archivo más liviano que sirve para comparar. */
async function editsOf(db: Db, productId: string): Promise<Edit[]> {
  const edits = await db.photoEdit.findMany({
    where: { productId, archivedAt: null },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    select: {
      id: true,
      asIs: true,
      originalUrl: true,
      originalType: true,
      variantKey: true,
      runs: { where: { step: LAST_PHOTO_STEP, status: 'APPROVED', jpgUrl: { not: null } }, orderBy: { createdAt: 'desc' }, take: 1, select: { id: true, jpgUrl: true } },
    },
  });
  return edits.flatMap((e): Edit[] => {
    if (e.asIs) return ['image/jpeg', 'image/png', 'image/webp'].includes(e.originalType) ? [{ id: e.id, variantKey: e.variantKey, file: e.originalUrl, version: `o:${e.id}` }] : [];
    const run = e.runs[0];
    return run?.jpgUrl ? [{ id: e.id, variantKey: e.variantKey, file: run.jpgUrl, version: `p:${run.id}` }] : [];
  });
}

export type FoundPhoto = { publicationId: string; externalId: string | null; photoId: string; position: number; editId: string; distance: number };
// Cada foto del canal comparada: la corregida más parecida, la segunda, y por qué no se reconoció.
export type PhotoScore = { publicationId: string; externalId: string | null; photoId: string; position: number; best: number | null; second: number | null; editId: string | null; why: string | null };

/**
 * Compara las fotos del canal de cada publicación con las corregidas de su
 * producto. Una foto del canal es una corregida si es la más parecida, por
 * debajo del tope y con margen sobre la segunda, y si esa corregida es de la
 * medida de la publicación (o de todas): una foto de otra medida no se
 * reconoce. Con dryRun no guarda nada. Con force compara aunque ya lo haya hecho.
 */
export async function findCorrectedPhotosInChannel(
  db: Db,
  opts: { publicationIds?: string[]; budgetMs: number; loaders?: PhotoLoaders; dryRun?: boolean; force?: boolean },
): Promise<{ found: FoundPhoto[]; scores: PhotoScore[]; checked: number; pending: boolean }> {
  const started = Date.now();
  const over = () => Date.now() - started > opts.budgetMs;
  const loaders = opts.loaders ?? defaultLoaders(db);
  const pubs = await db.publication.findMany({
    where: {
      externalId: { not: null },
      channelCopy: { missingSince: null },
      product: { photoEdits: { some: { archivedAt: null } } },
      ...(opts.publicationIds ? { id: { in: opts.publicationIds } } : {}),
    },
    orderBy: [{ productId: 'asc' }, { createdAt: 'asc' }],
    select: {
      id: true,
      externalId: true,
      productId: true,
      variantKey: true,
      product: { select: { variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } },
      channelCopy: { select: { photos: true, photoIds: true, variations: true, details: true, photoOrigins: true, photoFound: true, photoCheckedKey: true } },
      textImages: { where: { channelPhotoId: { not: null } }, select: { channelPhotoId: true } },
    },
  });
  const editsBy = new Map<string, Edit[]>();
  const editPrints = new Map<string, Print | null>();
  const photoPrints = new Map<string, Print | null>();
  const found: FoundPhoto[] = [];
  const scores: PhotoScore[] = [];
  let checked = 0;
  for (const p of pubs) {
    if (over()) return { found, scores, checked, pending: true };
    const copy = p.channelCopy!;
    if (!editsBy.has(p.productId)) editsBy.set(p.productId, await editsOf(db, p.productId));
    const edits = editsBy.get(p.productId)!;
    if (edits.length === 0) continue;
    const refs = channelPhotos(copy.photos, copy.photoIds, copy.variations).filter((r): r is Extract<PhotoRef, { kind: 'channel' }> => r.kind === 'channel');
    const key = `${edits.map((e) => e.version).join(',')}|${refs.map((r) => r.id).join(',')}`;
    if (!opts.force && copy.photoCheckedKey === key) continue;
    const origins = photoOriginsOf(copy.photoOrigins);
    const taken = new Set(p.textImages.map((t) => t.channelPhotoId!));
    const candidates = refs
      .map((r, position) => ({ ...r, position }))
      .filter((r) => r.url && !origins[r.id] && !taken.has(r.id))
      .slice(0, MAX_CANDIDATES);
    // Las corregidas que la app ya sabe dónde están en esta publicación no se buscan de nuevo.
    const placed = new Set(refs.flatMap((r) => (origins[r.id] ? [origins[r.id]] : [])));
    const measures = measuresOf(p.product.variants);
    const sole = measures.length >= 2 ? soleMeasureOf(measures, copy, p.variantKey) : null;
    const added: Record<string, string> = {};
    if (candidates.length > 0 && edits.some((e) => !placed.has(e.id))) {
      for (const c of candidates) {
        if (photoPrints.has(c.id)) continue;
        if (over()) return { found, scores, checked, pending: true };
        const data = await loaders.photo(c.url).catch(() => null);
        photoPrints.set(c.id, data ? await printOf(data) : null);
      }
      for (const e of edits) {
        if (editPrints.has(e.id)) continue;
        if (over()) return { found, scores, checked, pending: true };
        const data = await loaders.edit(e.file).catch(() => null);
        editPrints.set(e.id, data ? await printOf(data) : null);
      }
      // Cada foto del canal con su corregida más parecida, entre todas las del producto.
      const wanted: { photo: (typeof candidates)[number]; edit: Edit; d: number }[] = [];
      for (const c of candidates) {
        const theirs = photoPrints.get(c.id);
        const base = { publicationId: p.id, externalId: p.externalId, photoId: c.id, position: c.position + 1 };
        if (!theirs) {
          scores.push({ ...base, best: null, second: null, editId: null, why: 'No se pudo bajar la foto del canal.' });
          continue;
        }
        const ranked = edits
          .flatMap((e) => {
            const mine = editPrints.get(e.id);
            return mine ? [{ edit: e, d: distance(mine, theirs) }] : [];
          })
          .sort((a, b) => a.d - b.d);
        const best = ranked[0];
        const second = ranked[1]?.d ?? null;
        const round = (n: number | null) => (n === null ? null : Math.round(n * 10) / 10);
        let why: string | null = null;
        if (!best) why = 'No se pudieron leer las fotos corregidas.';
        else if (best.d > SAME_MAX) why = 'No se parece a ninguna corregida.';
        else if (second !== null && second - best.d < MARGIN) why = 'Se parece a dos corregidas por igual.';
        else if (sole && best.edit.variantKey !== null && best.edit.variantKey !== sole.key) why = 'Es una foto corregida de otra medida.';
        else if (placed.has(best.edit.id)) why = 'Esa corregida ya está en otra foto de la publicación.';
        scores.push({ ...base, best: round(best?.d ?? null), second: round(second), editId: best?.edit.id ?? null, why });
        if (best && !why) wanted.push({ photo: c, edit: best.edit, d: best.d });
      }
      // Si dos fotos del canal son la misma corregida, la más parecida.
      const used = new Set<string>();
      for (const w of wanted.sort((a, b) => a.d - b.d)) {
        if (used.has(w.edit.id)) continue;
        used.add(w.edit.id);
        added[w.photo.id] = w.edit.id;
        found.push({ publicationId: p.id, externalId: p.externalId, photoId: w.photo.id, position: w.photo.position + 1, editId: w.edit.id, distance: Math.round(w.d * 10) / 10 });
      }
    }
    checked++;
    if (opts.dryRun) continue;
    const before = Array.isArray(copy.photoFound) ? copy.photoFound.filter((x): x is string => typeof x === 'string') : [];
    await db.channelCopy.update({
      where: { publicationId: p.id },
      data: {
        photoCheckedKey: key,
        ...(Object.keys(added).length > 0
          ? { photoOrigins: { ...origins, ...added } as Prisma.InputJsonValue, photoFound: [...new Set([...before, ...Object.keys(added)])] as Prisma.InputJsonValue }
          : {}),
      },
    });
  }
  return { found, scores, checked, pending: false };
}
