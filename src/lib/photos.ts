import type { PrismaClient } from '@/generated/prisma/client';
import { Prisma } from '@/generated/prisma/client';
import { channelPhotoUrl } from '@/channels';
import { isUniqueViolation } from '@/domain/publications';
import { folderUrl, getFile, knownFolderId, listFiles, withDriveToken, type DriveFile } from './drive';
import { CHANNEL_PHOTO_MAX_BYTES, ORIGINAL_MAX_BYTES, originalTypeFor, photoFolderId, photoOwner } from './photo-files';
import { setAsIs, startPhoto } from './photo-queue';
import { driveRef } from './stored-files';

// Las fotos de un producto en la línea de imágenes. Los originales se guardan
// en la carpeta Fotos / Originales del producto en el Drive: los que se suben
// desde la app, los que se bajan del canal y los que se copian a la carpeta
// desde la Mac. Recibe la base por parámetro para poder probarlo con una base
// de prueba y un Google simulado.

export class PhotoError extends Error {}

// ───────────────────────────── Sumar fotos ─────────────────────────────

// Una foto que ya viene editada no entra a la cola: se usa tal cual.
async function createEdit(
  db: PrismaClient,
  data: Omit<Prisma.PhotoEditUncheckedCreateInput, 'position'>,
) {
  return db.$transaction(async (tx) => {
    const last = await tx.photoEdit.aggregate({ where: { productId: data.productId }, _max: { position: true } });
    const edit = await tx.photoEdit.create({ data: { ...data, position: (last._max.position ?? -1) + 1 } });
    if (!data.asIs) await startPhoto(tx, edit.id);
    return edit;
  });
}

/** Por qué una foto no se puede usar tal cual en el canal de la publicación, o null si se puede. */
export type AsIsCheck = (file: { type: string; size: number }) => string | null;

/** Si el archivo sirve como original. Null si sirve, o el motivo. */
export function originalProblem(file: { name: string; size?: string | number | null }): string | null {
  if (!originalTypeFor(file.name)) return `${file.name}: solo fotos JPG, PNG, HEIC o TIFF.`;
  if (Number(file.size ?? 0) > ORIGINAL_MAX_BYTES) return `${file.name}: pesa más de 100 MB.`;
  return null;
}

/**
 * Anota un original que ya está en el Drive y arranca su línea, o lo deja para
 * usarlo tal cual. Si ya estaba anotado, no lo repite.
 */
export async function addDriveOriginal(
  db: PrismaClient,
  args: {
    productId: string;
    file: { id: string; name: string; size?: string | number | null };
    userId: string | null;
    asIs?: boolean;
    // Sacada en Registro de productos: su paso del protocolo y su medida.
    shot?: ShotMarks;
  },
) {
  const problem = originalProblem(args.file);
  if (problem) throw new PhotoError(problem);
  const originalUrl = driveRef(args.file.id);
  const shot = args.shot ? { shot: true, ...args.shot } : {};
  const existing = await db.photoEdit.findUnique({ where: { originalUrl } });
  // Si al leer la carpeta ya había entrado a la línea, se le anota lo del registro.
  if (existing) return args.shot && !existing.shot ? db.photoEdit.update({ where: { id: existing.id }, data: shot }) : existing;
  try {
    return await createEdit(db, {
      productId: args.productId,
      source: 'UPLOAD',
      originalUrl,
      originalName: args.file.name.trim().slice(0, 200) || 'foto',
      originalType: originalTypeFor(args.file.name)!,
      originalSize: Number(args.file.size ?? 0),
      asIs: args.asIs ?? false,
      createdById: args.userId,
      ...shot,
    });
  } catch (e) {
    // La anotó otro pedido a la vez, por ejemplo al leer la carpeta.
    if (!isUniqueViolation(e)) throw e;
    const edit = await db.photoEdit.findUniqueOrThrow({ where: { originalUrl } });
    return args.shot && !edit.shot ? db.photoEdit.update({ where: { id: edit.id }, data: shot }) : edit;
  }
}

/** Lo que anota Registro de productos en una foto o un video: el paso del protocolo y la medida. */
export type ShotMarks = { shootStepId: string | null; variantKey: string | null; variantLabel: string | null };

async function productInAccount(db: PrismaClient, accountId: string, productId: string) {
  const p = await db.product.findFirst({ where: { id: productId, accountId }, select: { id: true } });
  if (!p) throw new PhotoError('El producto no es de esta cuenta.');
}

/**
 * Anota los originales que el navegador terminó de subir al Drive. Confirma
 * con Google que estén en la carpeta Originales del producto. Con asIs, se
 * usan tal cual; la que el canal no acepta así queda para corregir en la Mac.
 */
export async function addUploadedOriginals(
  db: PrismaClient,
  args: { accountId: string; productId: string; fileIds: string[]; userId: string | null; asIs?: AsIsCheck },
): Promise<{ added: number; problems: string[] }> {
  await productInAccount(db, args.accountId, args.productId);
  const owner = await photoOwner(db, args.productId);
  return withDriveToken(db, async (token, email) => {
    const folderId = await photoFolderId(db, token, email, owner, 'originales');
    let added = 0;
    const problems: string[] = [];
    for (const id of args.fileIds.slice(0, 50)) {
      const file = await getFile(token, id, 'id,name,size,parents,trashed');
      if (!file || file.trashed || !file.parents?.includes(folderId)) {
        problems.push('Una foto no quedó en la carpeta del producto. Probá de nuevo.');
        continue;
      }
      try {
        const type = originalTypeFor(file.name ?? '') ?? '';
        const problem = args.asIs ? args.asIs({ type, size: Number(file.size ?? 0) }) : null;
        if (problem) problems.push(`${file.name}: ${problem} Quedó para corregir en la Mac.`);
        const asIs = Boolean(args.asIs) && !problem;
        const edit = await addDriveOriginal(db, { productId: args.productId, file, userId: args.userId, asIs });
        // Si al leer la carpeta ya había entrado a la línea, igual se usa tal cual.
        if (asIs && !edit.asIs) await setAsIs(db, { editId: edit.id, asIs: true });
        added++;
      } catch (e) {
        if (!(e instanceof PhotoError)) throw e;
        problems.push(e.message);
      }
    }
    return { added, problems };
  });
}

/**
 * Lee la carpeta Originales del producto: las fotos que se copiaron desde la
 * Mac entran a la línea. Las que se sacaron de la lista no vuelven a entrar.
 */
export async function syncOriginals(
  db: PrismaClient,
  args: { accountId: string; productId: string },
): Promise<{ added: number; skipped: string[]; folderUrl: string | null }> {
  await productInAccount(db, args.accountId, args.productId);
  const owner = await photoOwner(db, args.productId);
  return withDriveToken(db, async (token, email) => {
    const folderId = await photoFolderId(db, token, email, owner, 'originales');
    const photos = await knownFolderId(db, `fotos:${args.productId}`, email);
    const files: DriveFile[] = await listFiles(token, `'${folderId}' in parents and trashed=false and mimeType != 'application/vnd.google-apps.folder'`, 'id,name,size,createdTime');
    const known = new Set(
      (await db.photoEdit.findMany({ where: { originalUrl: { in: files.map((f) => driveRef(f.id)) } }, select: { originalUrl: true } })).map((e) => e.originalUrl),
    );
    let added = 0;
    const skipped: string[] = [];
    // Los pasos y las medidas del producto se leen una vez, y solo si hay algo nuevo.
    let marksOf: ((name: string) => { shootStepId: string | null; variantKey: string | null; variantLabel: string | null }) | null = null;
    const nameMarks = async () => (marksOf ??= await (await import('./photo-drive')).nameMarksFor(db, args));
    for (const f of files) {
      if (known.has(driveRef(f.id))) continue;
      const problem = originalProblem(f);
      if (problem) {
        skipped.push(problem);
        continue;
      }
      const edit = await addDriveOriginal(db, { productId: args.productId, file: f, userId: null });
      // El nombre que arma Registro de productos trae el paso del protocolo y la medida: se le marcan.
      const marks = (await nameMarks())(f.name ?? '');
      if (marks.shootStepId || marks.variantKey) {
        await db.photoEdit.update({ where: { id: edit.id }, data: { ...(marks.shootStepId && !edit.shootStepId ? { shootStepId: marks.shootStepId } : {}), ...(marks.variantKey && !edit.variantKey ? { variantKey: marks.variantKey, variantLabel: marks.variantLabel } : {}) } });
      }
      added++;
    }
    return { added, skipped, folderUrl: photos ? folderUrl(photos) : null };
  });
}

const CHANNEL_TYPES: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

export type ChannelPhotoDeps = {
  fetch: typeof fetch;
  // Guarda la foto en la carpeta Originales y devuelve dónde quedó.
  put: (name: string, body: ArrayBuffer, contentType: string) => Promise<{ url: string }>;
};

async function downloadPhoto(f: typeof fetch, url: string): Promise<{ body: ArrayBuffer; type: string } | null> {
  const res = await f(url, { signal: AbortSignal.timeout(30_000), redirect: 'follow' });
  if (!res.ok) return null;
  const type = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
  if (!CHANNEL_TYPES[type]) throw new PhotoError('El canal no devolvió una foto JPG, PNG o WEBP.');
  const body = await res.arrayBuffer();
  if (body.byteLength > CHANNEL_PHOTO_MAX_BYTES) throw new PhotoError('La foto del canal pesa demasiado.');
  return { body, type };
}

/**
 * Suma a la línea las fotos que el producto tiene publicadas, en su tamaño
 * más grande. Las baja del canal y las guarda como original.
 * Las que ya están en la línea no se repiten.
 */
/** Lo que guarda el canal de una publicación del producto: sus fotos y cuáles subió la app. */
type CopyPhotos = { photos: unknown; photoIds: unknown; photoOrigins: unknown };

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/**
 * Las fotos publicadas del producto, sin repetir: las de su ficha y las que
 * tienen sus publicaciones en el canal, primero las de la publicación pedida.
 * Las que subió la app (corregidas e imágenes con texto) ya son de la app: no
 * se vuelven a bajar como originales.
 */
async function publishedPhotos(db: PrismaClient, args: { productId: string; publicationId?: string | null }): Promise<{ list: PublishedPhoto[]; texts: PublishedPhoto[] }> {
  const [assets, pubs, textLinks] = await Promise.all([
    db.asset.findMany({ where: { productId: args.productId, kind: 'PHOTO' }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }], select: { url: true } }),
    db.publication.findMany({
      where: { productId: args.productId, channelCopy: { isNot: null } },
      orderBy: { createdAt: 'asc' },
      select: { id: true, externalId: true, channelCopy: { select: { photos: true, photoIds: true, photoOrigins: true } } },
    }),
    // Las imágenes con texto que la app reconoce en el canal, en cualquier publicación del producto.
    db.publicationTextImage.findMany({
      where: { channelPhotoId: { not: null }, publication: { productId: args.productId } },
      select: { channelPhotoId: true, textImage: { select: { slot: true, fromDrive: true, fileName: true } } },
    }),
  ]);
  const textOf = new Map(textLinks.map((t) => [t.channelPhotoId!, t.textImage]));
  const ordered = [...pubs.filter((p) => p.id === args.publicationId), ...pubs.filter((p) => p.id !== args.publicationId)];
  const texts: PublishedPhoto[] = [];
  const fromChannel = ordered.flatMap((p) => {
    const copy = p.channelCopy as CopyPhotos;
    const ids = strings(copy.photoIds);
    const origins = new Set(copy.photoOrigins && typeof copy.photoOrigins === 'object' ? Object.keys(copy.photoOrigins as object) : []);
    return strings(copy.photos).flatMap((url, i): PublishedPhoto[] => {
      const source = `${p.externalId ?? 'sin código'}, foto ${i + 1}`;
      const id = ids[i];
      const text = id ? textOf.get(id) : undefined;
      if (text) {
        texts.push({ url, source, channelPhotoId: id, note: text.fromDrive ? `Es la imagen con texto del Drive ${text.fileName ?? ''}`.trim() : `Es la imagen con texto ${text.slot}` });
        return [];
      }
      // Las que subió la app desde una foto corregida ya son de la app.
      if (id && origins.has(id)) return [];
      return [{ url, source, channelPhotoId: id ?? null, note: null }];
    });
  });
  const seen = new Set<string>();
  const list: PublishedPhoto[] = [];
  for (const photo of [...assets.map((a, i) => ({ url: a.url, source: `ficha del producto, foto ${i + 1}`, channelPhotoId: null, note: null })), ...fromChannel]) {
    const key = channelPhotoUrl(photo.url) ?? photo.url;
    if (seen.has(key)) continue;
    seen.add(key);
    list.push(photo);
  }
  return { list, texts };
}

/** Una foto publicada del producto y de dónde sale: de qué código del canal y en qué lugar, o de la ficha. */
export type PublishedPhoto = { url: string; source: string; channelPhotoId: string | null; note: string | null };

export type AddedPhoto = { source: string; result: 'sumada' | 'ya estaba' | 'no se sumó'; reason: string | null };

/**
 * Suma a la línea las fotos publicadas del producto, en su tamaño más grande:
 * las de su ficha y las que tienen sus publicaciones en el canal.
 */
export async function addChannelPhotos(
  db: PrismaClient,
  args: { productId: string; userId: string | null; publicationId?: string | null },
  deps: ChannelPhotoDeps,
): Promise<{ added: number; already: number; failed: string[]; photos: AddedPhoto[] }> {
  const [{ list: urls, texts }, edits] = await Promise.all([
    publishedPhotos(db, args),
    db.photoEdit.findMany({ where: { productId: args.productId, archivedAt: null, channelUrl: { not: null } }, select: { channelUrl: true } }),
  ]);
  // La misma foto puede estar guardada con otro tamaño en el link.
  const taken = new Set(edits.map((e) => channelPhotoUrl(e.channelUrl!) ?? e.channelUrl!));
  let added = 0;
  let already = 0;
  const failed: string[] = [];
  // Las imágenes con texto ya son de la app: no se suman.
  const photos: AddedPhoto[] = texts.map((t) => ({ source: t.source, result: 'no se sumó', reason: `${t.note}: ya es de la app.` }));
  for (const [i, { url, source }] of urls.entries()) {
    const full = channelPhotoUrl(url);
    if (!full) {
      failed.push(`Foto ${i + 1}: no es un link de un canal conocido.`);
      photos.push({ source, result: 'no se sumó', reason: 'No es un link de un canal conocido.' });
      continue;
    }
    if (taken.has(full)) {
      already++;
      photos.push({ source, result: 'ya estaba', reason: null });
      continue;
    }
    try {
      // Si la versión grande no está, vale la que está publicada.
      const photo = (await downloadPhoto(deps.fetch, full)) ?? (full !== url ? await downloadPhoto(deps.fetch, url) : null);
      if (!photo) throw new PhotoError('El canal no la entregó.');
      const name = `publicada-${i + 1}.${CHANNEL_TYPES[photo.type]}`;
      const stored = await deps.put(name, photo.body, photo.type);
      await createEdit(db, {
        productId: args.productId,
        source: 'CHANNEL',
        originalUrl: stored.url,
        originalName: name,
        originalType: photo.type,
        originalSize: photo.body.byteLength,
        channelUrl: url,
        createdById: args.userId,
      });
      taken.add(full);
      added++;
      photos.push({ source, result: 'sumada', reason: null });
    } catch (e) {
      const why = e instanceof PhotoError ? e.message : 'no se pudo bajar.';
      failed.push(`Foto ${i + 1} (${source}): ${why}`);
      photos.push({ source, result: 'no se sumó', reason: why });
    }
  }
  return { added, already, failed, photos };
}

// ───────────────────────────── Para la pantalla ─────────────────────────────

/** Las fotos del producto en la línea, con todos sus intentos. */
export async function loadPhotoLine(db: PrismaClient, productId: string) {
  return db.photoEdit.findMany({
    where: { productId, archivedAt: null },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    include: {
      runs: { orderBy: { createdAt: 'asc' }, include: { decidedBy: { select: { name: true } } } },
      shootStep: { select: { title: true } },
    },
  });
}

export async function countChannelPhotos(db: PrismaClient, productId: string, publicationId?: string | null) {
  return (await publishedPhotos(db, { productId, publicationId })).list.filter((p) => channelPhotoUrl(p.url) !== null).length;
}
