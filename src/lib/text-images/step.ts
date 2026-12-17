import { createHash } from 'node:crypto';
import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { requestTextImage, type TextImageInput, type TextImageResult } from '@/ai/text-images';
import { ProposalError } from '@/ai/request';
import { LAST_PHOTO_STEP } from '@/domain/photo-steps';
import { richTextToMarkdown } from '@/domain/research';
import {
  brandKeyOf,
  cleanPiece,
  DEFAULT_SEAL,
  emptyPiece,
  parsePiece,
  pieceLengthNotes,
  pieceMissing,
  pieceSchema,
  pieceVersion,
  usedBrands,
  type PieceContent,
  type PieceVersion,
} from '@/domain/text-images';
import { descriptionInput } from '@/lib/descriptions';
import { folderOwner, textImagesFolder, ensureFolder, uploadContent, withDriveToken } from '@/lib/drive';
import { familyOf } from '@/lib/families';
import { photoFileHref } from '@/lib/photo-rules';
import { driveRef, readStored, removeStored } from '@/lib/stored-files';
import { brandLogoHref, brandsForPiece, listBrands } from './brands';
import { textImageHref } from './files';
import type { PieceFit } from './piece-html';
import { renderPiece, type PieceRenderer } from './render';
import { draftsForTextImage, findTextImagesInChannel, type FoundCode, type TextDraftsResult } from './channel-codes';
import { placeTextImages } from './place';
import { conflictNotes, optionGroups, sharedTexts, type SharedPiece } from './sharing';

// El paso Imágenes con texto: las piezas de una publicación, o de toda su
// familia (las mismas para todas sus medidas), cada una con su número
// (Imagen 1, Imagen 2...), su foto, su lugar fijo en Organización de
// multimedia, la IA que la completa y el PNG que arma el servidor. Recibe la
// base por parámetro para poder probarla.

type Db = PrismaClient;

export class TextImageError extends Error {}

// Cuántas imágenes con texto puede tener una publicación, y el lugar más lejano en multimedia.
export const MAX_TEXT_IMAGES = 4;
export const MAX_MEDIA_PLACE = 30;

// ───────────────────────────── La publicación y su familia ─────────────────────────────

async function publicationFor(db: Db, accountId: string, publicationId: string) {
  const pub = await db.publication.findFirst({
    where: { id: publicationId, product: { accountId } },
    select: { id: true, title: true, productId: true, product: { select: { name: true } } },
  });
  if (!pub) throw new TextImageError('La publicación no es de esta cuenta.');
  return pub;
}

/** Las publicaciones que comparten la pieza: toda la familia, o solo ella, cada una con sus formas de cobro. */
async function sharing(db: Db, publicationId: string): Promise<{ ids: string[]; family: boolean; measure: number }> {
  const family = await familyOf(db, publicationId);
  const base = family && family.members.length > 1 ? family.members.map((m) => m.id) : [publicationId];
  const groups = await optionGroups(db, base);
  const ids = [...new Set([...base, ...[...groups.values()].flatMap((g) => g.map((p) => p.id))])];
  return { ids, family: base.length > 1, measure: groups.get(publicationId)?.length ?? 1 };
}

/**
 * Las piezas de la publicación, por número: la suya; si no, la de su medida
 * (la principal y sus formas de cobro); si no, la de su familia. Con dos
 * distintas en la medida no se elige sola: queda la suya o ninguna, con aviso.
 */
async function piecesWith(db: Db, publicationId: string) {
  const { ids } = await sharing(db, publicationId);
  const shared = (await sharedTexts(db, [publicationId])).get(publicationId);
  const bySlot = new Map<number, SharedPiece>();
  for (const x of [...(shared?.pieces ?? [])].sort((a, b) => Number(b.own) - Number(a.own))) {
    if (!x.textImage.fromDrive && !bySlot.has(x.textImage.slot)) bySlot.set(x.textImage.slot, x.textImage);
  }
  const conflicts = shared?.conflicts ?? [];
  const blocked = new Set(conflicts.map((c) => c.slot));
  const links = await db.publicationTextImage.findMany({ where: { publicationId: { in: ids }, textImage: { fromDrive: false } }, select: { textImage: true } });
  for (const l of links) if (!bySlot.has(l.textImage.slot) && !blocked.has(l.textImage.slot)) bySlot.set(l.textImage.slot, l.textImage);
  return { pieces: [...bySlot.values()].sort((a, b) => a.slot - b.slot), conflicts };
}

async function piecesOf(db: Db, publicationId: string) {
  return (await piecesWith(db, publicationId)).pieces;
}

/** Deja la pieza en las publicaciones que la comparten y no tienen otra con ese número. */
async function linkShared(db: Db | Prisma.TransactionClient, piece: { id: string; slot: number }, ids: string[]): Promise<void> {
  const taken = await db.publicationTextImage.findMany({
    where: { publicationId: { in: ids }, textImageId: { not: piece.id }, textImage: { fromDrive: false, slot: piece.slot } },
    select: { publicationId: true },
  });
  const skip = new Set(taken.map((t) => t.publicationId));
  await db.publicationTextImage.createMany({ data: ids.filter((id) => !skip.has(id)).map((publicationId) => ({ publicationId, textImageId: piece.id })), skipDuplicates: true });
}

/**
 * Con dos imágenes con texto distintas en la misma medida: deja la de una
 * publicación para toda la medida. Las otras salen de esas publicaciones y de
 * su Organización de multimedia; su PNG queda en el Drive.
 */
export async function chooseSharedTextImage(db: Db, args: { accountId: string; publicationId: string; fromPublicationId: string; slot?: number }): Promise<{ kept: string; removed: number }> {
  const slot = args.slot ?? 1;
  checkSlot(slot);
  const pub = await publicationFor(db, args.accountId, args.publicationId);
  const group = (await optionGroups(db, [pub.id])).get(pub.id)!.map((p) => p.id);
  if (!group.includes(args.fromPublicationId)) throw new TextImageError('Esa publicación no es de la misma medida: tiene que ser la principal o una de sus formas de cobro.');
  const links = await db.publicationTextImage.findMany({
    where: { publicationId: { in: group }, textImage: { fromDrive: false, slot } },
    select: { publicationId: true, textImageId: true },
  });
  const kept = links.find((l) => l.publicationId === args.fromPublicationId)?.textImageId;
  if (!kept) throw new TextImageError(`Esa publicación no tiene la imagen con texto ${slot}.`);
  const others = [...new Set(links.filter((l) => l.textImageId !== kept).map((l) => l.textImageId))];
  if (others.length > 0) {
    await placeTextImages(db, group, { remove: others });
    await db.publicationTextImage.deleteMany({ where: { publicationId: { in: group }, textImageId: { in: others } } });
  }
  await db.publicationTextImage.createMany({ data: group.map((publicationId) => ({ publicationId, textImageId: kept })), skipDuplicates: true });
  await placeTextImages(db, group);
  return { kept, removed: others.length };
}

/** La pieza de ese número, o null si todavía no hay. */
async function pieceOf(db: Db, publicationId: string, slot: number) {
  return (await piecesOf(db, publicationId)).find((p) => p.slot === slot) ?? null;
}

function checkSlot(slot: number) {
  if (!Number.isInteger(slot) || slot < 1 || slot > MAX_TEXT_IMAGES) throw new TextImageError(`Puede haber hasta ${MAX_TEXT_IMAGES} imágenes con texto por publicación.`);
}

function checkPlace(place: number | null) {
  if (place !== null && (!Number.isInteger(place) || place < 1 || place > MAX_MEDIA_PLACE)) {
    throw new TextImageError(`El lugar en Organización de multimedia va del 1 al ${MAX_MEDIA_PLACE}.`);
  }
}

// ───────────────────────────── Las fotos ─────────────────────────────

/** Las fotos del paso Fotos que puede llevar la pieza: las corregidas, con su PNG sin fondo, y las que se usan tal cual. */
async function photoOptions(db: Db, productId: string) {
  const edits = await db.photoEdit.findMany({
    where: { productId, archivedAt: null },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    select: {
      id: true,
      asIs: true,
      originalUrl: true,
      originalType: true,
      previewUrl: true,
      copiedFromId: true,
      copiedFromFile: true,
      runs: {
        where: { step: LAST_PHOTO_STEP, status: 'APPROVED', jpgUrl: { not: null } },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { id: true, pngUrl: true, jpgUrl: true },
      },
    },
  });
  // Las copiadas de otro producto entran como archivo terminado: se nombran por lo que son allá, como en Organización de multimedia.
  const sourceIds = [...new Set(edits.flatMap((e) => (e.copiedFromId ? [e.copiedFromId] : [])))];
  const sources = new Map((sourceIds.length > 0 ? await db.photoEdit.findMany({ where: { id: { in: sourceIds } }, select: { id: true, asIs: true, originalUrl: true, product: { select: { name: true } } } }) : []).map((s) => [s.id, s]));
  const copiedLabel = (e: (typeof edits)[number], n: number): string | null => {
    if (!e.copiedFromId) return null;
    const source = sources.get(e.copiedFromId);
    const corrected = source ? (e.copiedFromFile ? e.copiedFromFile !== source.originalUrl : !source.asIs) : true;
    return `${corrected ? `Corregida ${n}` : `Original ${n}, sin editar`}${source ? `, de ${source.product.name}` : ', de otro producto'}`;
  };
  return edits.flatMap((e, i) => {
    const n = i + 1;
    if (e.asIs) {
      const showable = ['image/jpeg', 'image/png', 'image/webp'].includes(e.originalType);
      return [
        {
          editId: e.id,
          label: copiedLabel(e, n) ?? `Original ${n}, sin editar`,
          href: photoFileHref(showable || !e.previewUrl ? 'original' : 'antes', { foto: e.id }),
          transparent: false,
          file: { url: e.originalUrl, type: showable ? e.originalType : 'image/jpeg', viaPreview: !showable && Boolean(e.previewUrl), preview: e.previewUrl },
          version: `original:${e.id}`,
        },
      ];
    }
    const run = e.runs[0];
    if (!run) return [];
    const png = Boolean(run.pngUrl);
    return [
      {
        editId: e.id,
        label: `Corregida ${n}`,
        href: photoFileHref(png ? 'png' : 'jpg', { paso: run.id }),
        transparent: png,
        file: { url: (run.pngUrl ?? run.jpgUrl)!, type: png ? 'image/png' : 'image/jpeg', viaPreview: false, preview: null },
        version: `paso:${run.id}`,
      },
    ];
  });
}

// ───────────────────────────── La huella del PNG ─────────────────────────────

/** Lo que tenía la pieza: si cambia algo, el PNG queda desactualizado. También si cambia el logo de una marca que usa. */
async function pieceHash(db: Db, content: PieceContent, photoVersion: string | null): Promise<string> {
  const keys = usedBrands(content);
  const brands =
    keys.length > 0 ? await db.vehicleBrand.findMany({ where: { key: { in: keys } }, orderBy: { key: 'asc' }, select: { key: true, name: true, logoUpdatedAt: true } }) : [];
  const print = JSON.stringify({ content, photo: photoVersion, brands: brands.map((b) => [b.key, b.name, b.logoUpdatedAt?.getTime() ?? null]) });
  return createHash('sha256').update(print).digest('hex');
}

// ───────────────────────────── El paso ─────────────────────────────


export async function loadTextImageStep(db: Db, args: { accountId: string; publicationId: string; slot?: number }) {
  const slot = args.slot ?? 1;
  checkSlot(slot);
  const pub = await publicationFor(db, args.accountId, args.publicationId);
  const [{ pieces, conflicts }, share, photos, brands] = await Promise.all([piecesWith(db, pub.id), sharing(db, pub.id), photoOptions(db, pub.productId), listBrands(db)]);
  const row = pieces.find((p) => p.slot === slot) ?? null;
  const content = row ? parsePiece(row.content) : emptyPiece();
  const photo = photos.find((p) => p.editId === row?.photoEditId) ?? null;
  const used = usedBrands(content);
  const known = new Map(brands.map((b) => [b.key, b]));
  const hash = row?.pngRef ? await pieceHash(db, content, photo?.version ?? null) : null;
  return {
    publication: { id: pub.id, title: pub.title, productName: pub.product.name },
    // En una familia, cuántas publicaciones comparten la pieza.
    sharedBy: share.family ? share.ids.length : 1,
    // La principal y sus formas de cobro comparten la pieza.
    sharedInMeasure: share.measure,
    // Dos distintas con el mismo número en la medida: cuál queda.
    conflicts: conflictNotes(conflicts),
    // La imagen que se está viendo, y todas las que tiene la publicación.
    slot,
    mediaPlace: row?.mediaPlace ?? null,
    pieces: pieces.map((p) => ({ slot: p.slot, mediaPlace: p.mediaPlace, generated: Boolean(p.pngRef) })),
    maxPieces: MAX_TEXT_IMAGES,
    content,
    saved: row !== null,
    photoEditId: photo?.editId ?? null,
    photos: photos.map(({ editId, label, href, transparent }) => ({ editId, label, href, transparent })),
    brands: brands.map((b) => ({ key: b.key, name: b.name, aliases: b.aliases, logo: brandLogoHref(b.key, b.logoUpdatedAt) })),
    version: pieceVersion(content),
    missing: pieceMissing(content),
    lengthNotes: pieceLengthNotes(content),
    // Las marcas que usa y que todavía no tienen logo, y las que ya no están en la base.
    withoutLogo: used.filter((k) => known.has(k) && !known.get(k)!.hasLogo).map((k) => known.get(k)!.name),
    unknownBrands: used.filter((k) => !known.has(k)),
    png:
      row?.pngRef && row.pngAt
        ? { id: row.id, href: textImageHref(row.id, row.pngAt), at: row.pngAt, outdated: hash !== row.pngHash }
        : null,
  };
}

export type TextImageStep = Awaited<ReturnType<typeof loadTextImageStep>>;

/**
 * Guarda la pieza, o parte de ella: lo que no llega queda como estaba. En una
 * familia se guarda una sola vez para todas sus medidas. Las marcas tienen que
 * estar en la base y la foto tiene que ser del paso Fotos del producto.
 */
export async function saveTextImage(
  db: Db,
  args: {
    accountId: string;
    publicationId: string;
    // Imagen 1, Imagen 2...; sin decir, la 1.
    slot?: number;
    content?: Partial<PieceContent>;
    photoEditId?: string | null;
    // El lugar fijo en Organización de multimedia, desde 1; null sin lugar fijo. Sin mandar, queda como estaba.
    mediaPlace?: number | null;
    userId: string | null;
  },
): Promise<void> {
  const slot = args.slot ?? 1;
  checkSlot(slot);
  if (args.mediaPlace !== undefined) checkPlace(args.mediaPlace);
  const pub = await publicationFor(db, args.accountId, args.publicationId);
  const row = await pieceOf(db, pub.id, slot);
  const before = row ? parsePiece(row.content) : emptyPiece();
  const merged = pieceSchema.safeParse({ ...before, ...(args.content ?? {}) });
  if (!merged.success) throw new TextImageError(problemOf(merged.error));
  const content = cleanPiece(merged.data);
  const brands = await listBrands(db);
  const missing = usedBrands(content).filter((k) => !brands.some((b) => b.key === k));
  if (missing.length > 0) throw new TextImageError(`Estas marcas no están en la base de marcas de vehículos: ${missing.join(', ')}.`);
  let photoEditId = row?.photoEditId ?? null;
  if (args.photoEditId !== undefined) {
    if (args.photoEditId !== null && !(await photoOptions(db, pub.productId)).some((p) => p.editId === args.photoEditId)) {
      throw new TextImageError('Esa foto no está lista en el paso Fotos de este producto.');
    }
    photoEditId = args.photoEditId;
  }
  if (args.mediaPlace) {
    const taken = (await piecesOf(db, pub.id)).find((p) => p.slot !== slot && p.mediaPlace === args.mediaPlace);
    if (taken) throw new TextImageError(`La imagen con texto ${taken.slot} ya va en el lugar ${args.mediaPlace}: elegí otro.`);
  }
  const { ids } = await sharing(db, pub.id);
  await db.$transaction(async (tx) => {
    const data = {
      content: content as Prisma.InputJsonValue,
      photoEditId,
      updatedById: args.userId,
      ...(args.mediaPlace !== undefined ? { mediaPlace: args.mediaPlace } : {}),
    };
    const id = row ? (await tx.textImage.update({ where: { id: row.id }, data })).id : (await tx.textImage.create({ data: { accountId: args.accountId, slot, ...data } })).id;
    // Todas las medidas de la familia la usan, y las formas de cobro de cada una.
    await linkShared(tx, { id, slot }, ids);
  });
  // Si ya tiene PNG y cambió su lugar, se mueve en Organización de multimedia.
  if (row?.pngRef && args.mediaPlace !== undefined && args.mediaPlace !== row.mediaPlace) await placeTextImages(db, ids);
}

/**
 * Saca una imagen con texto de la publicación y su familia, y de su
 * Organización de multimedia. El PNG queda en el Drive.
 */
export async function removeTextImage(db: Db, args: { accountId: string; publicationId: string; slot: number }): Promise<void> {
  checkSlot(args.slot);
  const pub = await publicationFor(db, args.accountId, args.publicationId);
  const row = await pieceOf(db, pub.id, args.slot);
  if (!row) throw new TextImageError('Esa imagen con texto no existe.');
  const { ids } = await sharing(db, pub.id);
  await placeTextImages(db, ids, { remove: [row.id] });
  await db.textImage.delete({ where: { id: row.id } });
}

function problemOf(e: { issues: { path: PropertyKey[]; message: string }[] }): string {
  const issue = e.issues[0];
  if (!issue) return 'Revisá los datos.';
  const where = issue.path.map(String).join(' › ');
  return where ? `${where}: ${issue.message}` : issue.message;
}

// ───────────────────────────── El PNG ─────────────────────────────

export type GenerateResult = { fit: PieceFit; at: Date; version: PieceVersion; found: FoundCode[]; drafts: TextDraftsResult };

/** Lo que el servidor le pasa a la pieza para armar el PNG: todo adentro, como data:. */
async function paintFor(db: Db, content: PieceContent, file: { url: string; type: string; viaPreview: boolean; preview: string | null } | null) {
  // Sin foto, ese lugar queda vacío en el PNG.
  let photoUrl: string | null = null;
  if (file) {
    const res = await readStored(db, file.viaPreview && file.preview ? file.preview : file.url);
    if (!res) throw new TextImageError('La foto ya no está guardada en el Drive. Elegí otra o sacala.');
    photoUrl = `data:${file.type};base64,${Buffer.from(await res.arrayBuffer()).toString('base64')}`;
  }
  return {
    content,
    photoUrl,
    brands: await brandsForPiece(db, usedBrands(content)),
    preview: false,
  };
}

/**
 * Arma el PNG de 1200 × 1200 en el servidor, igual a la vista previa, y lo
 * guarda en el Drive del producto. Si la pieza no entra ni achicando los ítems,
 * no lo arma: hay que juntar ítems.
 */
export async function generateTextImage(
  db: Db,
  args: { accountId: string; publicationId: string; slot?: number; userId: string | null; now?: Date },
  render: PieceRenderer = renderPiece,
): Promise<GenerateResult> {
  const slot = args.slot ?? 1;
  checkSlot(slot);
  const pub = await publicationFor(db, args.accountId, args.publicationId);
  const row = await pieceOf(db, pub.id, slot);
  if (!row) throw new TextImageError('Todavía no hay nada cargado en la imagen con texto.');
  const content = parsePiece(row.content);
  const photo = (await photoOptions(db, pub.productId)).find((p) => p.editId === row.photoEditId) ?? null;
  const missing = pieceMissing(content);
  if (missing.length > 0) throw new TextImageError(missing.join(' '));
  const { ids } = await sharing(db, pub.id);
  // La principal y las formas de cobro de la medida la llevan aunque se haya cargado en una sola.
  await linkShared(db, row, ids);
  // Antes de cambiar el PNG: en las que no tienen el código, cuál de las fotos del canal es la anterior.
  const found = row.pngRef ? await findOld(db, ids) : [];
  const { png, fit } = await render(await paintFor(db, content, photo?.file ?? null));
  if (!fit.fits) throw new TextImageError('No entra todo ni achicando los ítems al 55 %. Juntá ítems de la misma marca y el mismo motor, o acortá los textos.');
  const hash = await pieceHash(db, content, photo?.version ?? null);
  const at = args.now ?? new Date();
  const owner = await folderOwner(db, pub.productId);
  const name = `${pub.product.name} · imagen con texto ${slot} · ${at.toISOString().slice(0, 16).replace('T', ' ').replace(':', '.')}.png`;
  const ref = await withDriveToken(db, async (token, email) => {
    const folderId = await ensureFolder(db, token, email, textImagesFolder(owner.account, owner.product));
    return driveRef((await uploadContent(token, { folderId, name, type: 'image/png', data: png, properties: { mrbProducto: pub.productId } })).id);
  });
  const old = row.pngRef;
  await db.textImage.update({ where: { id: row.id }, data: { pngRef: ref, pngAt: at, pngHash: hash, updatedById: args.userId } });
  // El anterior, a la papelera del Drive. Si no se puede, queda ahí.
  // Si otra imagen con texto usa el mismo archivo (una copiada al recrear la publicación), queda.
  const shared = old && old !== ref ? await db.textImage.count({ where: { pngRef: old, id: { not: row.id } } }) : 0;
  if (old && old !== ref && shared === 0) await removeStored(db, old).catch((e) => console.error('No se pudo sacar el PNG anterior del Drive.', e));
  // Donde el canal tiene la anterior, la nueva va en su lugar: el borrador con las mismas fotos del canal, en el mismo orden.
  const drafts = await draftsForTextImage(db, { textImageId: row.id, publicationIds: ids });
  // Las que no tienen el código y tienen lugar fijo también quedaron en su lugar: en las fotos elegidas o en un borrador con las del canal.
  return { fit, at, version: fit.version, found, drafts };
}

/** Busca entre las fotos del canal la imagen con texto que todavía no tiene código. Si no se puede, sigue sin ella. */
async function findOld(db: Db, ids: string[]): Promise<FoundCode[]> {
  try {
    return (await findTextImagesInChannel(db, { publicationIds: ids, budgetMs: 15_000 })).found;
  } catch (e) {
    console.error('No se pudo buscar la imagen con texto entre las fotos del canal.', e);
    return [];
  }
}

/**
 * Qué pasaría al volver a generar el PNG, sin generarlo: en qué lugar del
 * borrador de cada publicación queda. Antes busca entre las fotos del canal
 * las que todavía no tienen el código.
 */
export async function previewTextImageDrafts(db: Db, args: { accountId: string; publicationId: string; slot?: number }): Promise<{ found: FoundCode[]; drafts: TextDraftsResult; mediaPlace: number | null }> {
  const slot = args.slot ?? 1;
  checkSlot(slot);
  const pub = await publicationFor(db, args.accountId, args.publicationId);
  const row = await pieceOf(db, pub.id, slot);
  if (!row) throw new TextImageError('Todavía no hay nada cargado en la imagen con texto.');
  const { ids } = await sharing(db, pub.id);
  const found = row.pngRef ? await findOld(db, ids) : [];
  return { found, drafts: await draftsForTextImage(db, { textImageId: row.id, publicationIds: ids, dryRun: true }), mediaPlace: row.mediaPlace };
}

// ───────────────────────────── Completar con IA ─────────────────────────────

type Requester = (input: TextImageInput) => Promise<TextImageResult>;

export type CompleteResult = { ok: true; costUsd: number; missingBrands: string[] } | { ok: false; error: string; costUsd: number };

/**
 * Pide a Claude todo el contenido a partir del paso Información y lo guarda.
 * La foto queda como estaba. Si ya hay contenido, solo lo reemplaza con replace.
 */
export async function completeTextImage(
  db: Db,
  args: { accountId: string; publicationId: string; slot?: number; userId: string | null; replace?: boolean },
  request: Requester = requestTextImage,
): Promise<CompleteResult> {
  const slot = args.slot ?? 1;
  checkSlot(slot);
  const pub = await publicationFor(db, args.accountId, args.publicationId);
  const row = await pieceOf(db, pub.id, slot);
  const current = row ? parsePiece(row.content) : emptyPiece();
  const filled = Boolean(current.TIPO_PRODUCTO || current.MOTOR || current.compatible.length || current.no_compatible.length || current.dudas.length);
  if (filled && !args.replace) return { ok: false, error: 'Ya hay contenido cargado: confirmá que querés reemplazarlo.', costUsd: 0 };
  const [info, qa, research, brands] = await Promise.all([
    descriptionInput(db, args.accountId, pub.id),
    db.publication.findUniqueOrThrow({ where: { id: pub.id }, select: { faq: true, answerRules: true } }),
    db.productResearch.findUnique({ where: { productId: pub.productId }, select: { competitorQuestions: true } }),
    listBrands(db),
  ]);
  let r: TextImageResult;
  try {
    r = await request({
      info,
      faq: richTextToMarkdown(qa.faq ?? null),
      rules: richTextToMarkdown(qa.answerRules ?? null),
      competitorQuestions: richTextToMarkdown(research?.competitorQuestions ?? null),
      brands: brands.map((b) => ({ key: b.key, name: b.name, aliases: b.aliases })),
    });
  } catch (e) {
    if (e instanceof ProposalError) return { ok: false, error: e.message, costUsd: e.usage?.costUsd ?? 0 };
    throw e;
  }
  const o = r.output;
  const missingBrands = [...new Set(o.marcas_faltantes.map((m) => m.trim()).filter(Boolean))];
  // Una clave que no está en la base no se inventa: el ítem queda sin marca.
  const item = (x: (typeof o.compatible)[number]) =>
    x.tipo === 'motor'
      ? { tipo: 'motor' as const, titulo: x.titulo, detalle: x.detalle }
      : { tipo: 'vehiculo' as const, marca: brandKeyOf(x.marca, brands), titulo: x.titulo, detalle: x.detalle };
  const content = {
    TIPO_PRODUCTO: o.TIPO_PRODUCTO,
    MOTOR: o.MOTOR,
    SELLO: DEFAULT_SEAL,
    compatible: o.compatible.map(item),
    no_compatible: o.no_compatible.map(item),
    TITULO_DUDAS: o.TITULO_DUDAS,
    dudas: o.dudas.slice(0, 4),
  };
  try {
    await saveTextImage(db, { accountId: args.accountId, publicationId: pub.id, slot, content, userId: args.userId });
  } catch (e) {
    if (e instanceof TextImageError) return { ok: false, error: e.message, costUsd: r.usage.costUsd };
    throw e;
  }
  return { ok: true, costUsd: r.usage.costUsd, missingBrands };
}
