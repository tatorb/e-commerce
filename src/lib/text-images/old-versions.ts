import { Prisma, type PrismaClient } from '@/generated/prisma/client';
import { channelPhotos, type PhotoRef } from '@/domain/media';
import { ensureFolder, fileContent, folderOwner, listFiles, textImagesFolder, withDriveToken } from '@/lib/drive';
import { driveIdOf } from '@/lib/drive';
import { photoOriginsOf } from '@/lib/media';
import { distance, printOf, SAME_MAX, type Print } from './channel-codes';

// Las imágenes con texto y las tablas viejas que quedaron en las galerías del
// canal como fotos comunes. Se reconocen comparando cada foto del canal con
// todas las versiones anteriores que hay en la carpeta Imágenes con texto del
// Drive del producto: los archivos que ya no son los de ahora, también los de
// la papelera. Recibe la base y los archivos por parámetro para poder probarlo.

type Db = PrismaClient;

export type OldKind = 'TEXT' | 'TABLE';
export const OLD_LABEL: Record<OldKind, 'imagen con texto vieja' | 'tabla vieja'> = { TEXT: 'imagen con texto vieja', TABLE: 'tabla vieja' };

export type OldLoaders = {
  // Las imágenes de la carpeta del producto, con las de la papelera. app: la armó la app.
  folder: (productId: string) => Promise<{ id: string; name: string; app: boolean }[]>;
  file: (fileId: string) => Promise<Uint8Array | null>;
  // Una foto del canal, por su link.
  photo: (url: string) => Promise<Uint8Array | null>;
};

// Las versiones que se guardan por producto y las fotos que se comparan por publicación, como mucho.
const MAX_VERSIONS = 60;
const MAX_CANDIDATES = 20;

const defaultLoaders = (db: Db): OldLoaders => ({
  folder: async (productId) => {
    const owner = await folderOwner(db, productId);
    return withDriveToken(db, async (token, email) => {
      const folderId = await ensureFolder(db, token, email, textImagesFolder(owner.account, owner.product));
      // Sin filtrar la papelera: ahí están las versiones anteriores.
      const files = await listFiles(token, `'${folderId}' in parents and mimeType contains 'image/'`, 'id,name,mimeType,trashed,appProperties');
      return files.map((f) => ({ id: f.id, name: f.name, app: Boolean(f.appProperties?.mrbProducto) }));
    });
  },
  file: async (fileId) =>
    withDriveToken(db, async (token) => {
      const res = await fileContent(token, fileId);
      return res ? new Uint8Array(await res.arrayBuffer()) : null;
    }),
  photo: async (url) => {
    const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
    return res.ok ? new Uint8Array(await res.arrayBuffer()) : null;
  },
});

/**
 * Las huellas de las versiones anteriores de las imágenes con texto de un producto: las de su carpeta del Drive que ya
 * no son las de ahora, también las de la papelera. Las tablas no.
 */
export async function oldTextPrints(db: Db, productId: string, budgetMs = 8_000): Promise<Print[]> {
  const versions = await collectOldVersions(db, { productId, loaders: defaultLoaders(db), until: Date.now() + budgetMs });
  return versions.filter((v) => v.kind === 'TEXT').map((v) => v.print);
}

const toText = (p: Print) => Array.from(p).join('');
const fromText = (s: string): Print => Uint8Array.from(s, (c) => (c === '1' ? 1 : 0));

/** Guarda la huella de las versiones anteriores de la carpeta del producto que todavía no se conocen. Devuelve todas. */
export async function collectOldVersions(db: Db, args: { productId: string; loaders: OldLoaders; until: number }): Promise<{ kind: OldKind; print: Print }[]> {
  const known = await db.textImageVersion.findMany({ where: { productId: args.productId }, select: { fileId: true, kind: true, print: true } });
  const files = await args.loaders.folder(args.productId).catch((e) => {
    console.error('No se pudo leer la carpeta Imágenes con texto del Drive.', e instanceof Error ? e.message : e);
    return null;
  });
  if (files) {
    // Las de ahora no son versiones viejas.
    const current = new Set(
      (await db.textImage.findMany({ where: { pngRef: { not: null }, publications: { some: { publication: { productId: args.productId } } } }, select: { pngRef: true } })).flatMap((t) => driveIdOf(t.pngRef) ?? []),
    );
    const have = new Set(known.map((k) => k.fileId));
    // Una que volvió a ser la de ahora deja de ser vieja.
    const back = known.filter((k) => current.has(k.fileId)).map((k) => k.fileId);
    if (back.length > 0) await db.textImageVersion.deleteMany({ where: { productId: args.productId, fileId: { in: back } } });
    for (const f of files) {
      if (current.has(f.id) || have.has(f.id) || known.length >= MAX_VERSIONS) continue;
      if (Date.now() > args.until) break;
      const data = await args.loaders.file(f.id).catch(() => null);
      const print = data ? await printOf(data) : null;
      if (!print) continue;
      const kind: OldKind = !f.app && /tabla/i.test(f.name) ? 'TABLE' : 'TEXT';
      await db.textImageVersion.createMany({ data: [{ productId: args.productId, kind, fileId: f.id, name: f.name, print: toText(print.print) }], skipDuplicates: true });
      known.push({ fileId: f.id, kind, print: toText(print.print) });
    }
    return known.filter((k) => !back.includes(k.fileId)).map((k) => ({ kind: k.kind as OldKind, print: fromText(k.print) }));
  }
  return known.map((k) => ({ kind: k.kind as OldKind, print: fromText(k.print) }));
}

/** Lo guardado: qué fotos del canal son una imagen con texto o una tabla vieja, por su código. */
export function oldTextsOf(raw: unknown): Record<string, OldKind> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, OldKind] => e[1] === 'TEXT' || e[1] === 'TABLE'));
}

/**
 * En las publicaciones de esos productos, marca las fotos del canal que son una versión anterior de una imagen con
 * texto o de una tabla. Lo ya comparado no se vuelve a comparar hasta que cambien las fotos del canal o aparezca
 * otra versión. No compara las corregidas que subió la app ni las que ya son la imagen con texto de ahora.
 */
export async function findOldTextsInChannel(db: Db, opts: { productIds: string[]; budgetMs: number; loaders?: OldLoaders }): Promise<{ found: { externalId: string | null; photoId: string; kind: OldKind }[]; pending: boolean }> {
  const until = Date.now() + opts.budgetMs;
  const loaders = opts.loaders ?? defaultLoaders(db);
  const found: { externalId: string | null; photoId: string; kind: OldKind }[] = [];
  const prints = new Map<string, Print | null>();
  for (const productId of [...new Set(opts.productIds)]) {
    if (Date.now() > until) return { found, pending: true };
    const pubs = await db.publication.findMany({
      where: { productId, externalId: { not: null }, channelCopy: { is: { missingSince: null } } },
      select: {
        id: true,
        externalId: true,
        channelCopy: { select: { photos: true, photoIds: true, variations: true, photoOrigins: true, oldTexts: true, oldTextsKey: true } },
        textImages: { where: { channelPhotoId: { not: null } }, select: { channelPhotoId: true } },
      },
    });
    if (pubs.length === 0) continue;
    const versions = await collectOldVersions(db, { productId, loaders, until });
    for (const p of pubs) {
      const refs = channelPhotos(p.channelCopy?.photos, p.channelCopy?.photoIds, p.channelCopy?.variations).filter((r): r is Extract<PhotoRef, { kind: 'channel' }> => r.kind === 'channel');
      const key = `${versions.length}|${refs.map((r) => r.id).join(',')}`;
      if (p.channelCopy?.oldTextsKey === key) continue;
      if (Date.now() > until) return { found, pending: true };
      const origins = photoOriginsOf(p.channelCopy?.photoOrigins);
      const taken = new Set(p.textImages.map((t) => t.channelPhotoId!));
      const marks: Record<string, OldKind> = {};
      if (versions.length > 0) {
        for (const c of refs.filter((r) => r.url && !origins[r.id] && !taken.has(r.id)).slice(0, MAX_CANDIDATES)) {
          if (!prints.has(c.id)) {
            const data = await loaders.photo(c.url).catch(() => null);
            prints.set(c.id, data ? ((await printOf(data))?.print ?? null) : null);
          }
          const mine = prints.get(c.id);
          if (!mine) continue;
          const best = versions.map((v) => ({ kind: v.kind, d: distance(mine, v.print) })).sort((a, b) => a.d - b.d)[0];
          if (best && best.d <= SAME_MAX) {
            marks[c.id] = best.kind;
            found.push({ externalId: p.externalId, photoId: c.id, kind: best.kind });
          }
        }
      }
      await db.channelCopy.update({ where: { publicationId: p.id }, data: { oldTexts: Object.keys(marks).length > 0 ? marks : Prisma.DbNull, oldTextsKey: key } });
    }
  }
  return { found, pending: false };
}

/** Lo mismo, sin cortar lo que se estaba haciendo si el Drive o el canal no responden. */
export async function findOldTextsQuietly(db: Db, opts: { productIds: string[]; budgetMs: number }): Promise<void> {
  try {
    await findOldTextsInChannel(db, opts);
  } catch (e) {
    console.error('No se pudieron buscar las imágenes con texto viejas en el canal.', e instanceof Error ? e.message : e);
  }
}
