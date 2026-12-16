import type { PrismaClient } from '@/generated/prisma/client';
import { isOwnStep, stepPicker } from '@/domain/photo-copy';
import { copyFile, driveIdOf, withDriveToken } from './drive';
import { finishedEdits } from './media';
import { baseName, photoFolderId, photoOwner, syncCorrected } from './photo-files';
import { addDriveOriginal } from './photos';
import { placeShotPhotos } from './shoot';

// Fotos del paso Fotos de un producto que pasan a otro. Copiar: las de detalle de la pieza
// van a un combo armado con ella; el archivo se copia en el Drive, a la carpeta del otro
// producto, y allá queda lista para usar tal cual, con su paso del protocolo. Mover: una
// foto que se sacó en el producto equivocado pasa al que corresponde.

export class PhotoCopyError extends Error {}

const SIN_PASO = 'sin paso';

type Pub = { id: string; productId: string; product: { name: string } };

async function pair(db: PrismaClient, accountId: string, fromId: string, toId: string): Promise<{ from: Pub; to: Pub }> {
  const select = { id: true, productId: true, product: { select: { name: true } } };
  const [from, to] = await Promise.all([
    db.publication.findFirst({ where: { id: fromId, product: { accountId } }, select }),
    db.publication.findFirst({ where: { id: toId, product: { accountId } }, select }),
  ]);
  if (!from || !to) throw new PhotoCopyError('La publicación no es de esta cuenta.');
  if (from.productId === to.productId) throw new PhotoCopyError('Las dos publicaciones son del mismo producto: sus fotos ya son las mismas.');
  return { from, to };
}

export type CopiedPhoto = { from: string; to: string; step: string | null };
export type CopyResult = { copied: CopiedPhoto[]; already: number; own: string[]; fromProduct: string; placed: number };

/**
 * Copia a otro producto las fotos listas de los pasos pedidos ("todos" para todos; "sin paso" suma las que no
 * salieron de un paso). Nunca las de los pasos propios de cada producto. Una foto ya copiada no se repite.
 */
export async function copyPhotosToProduct(
  db: PrismaClient,
  args: { accountId: string; fromPublicationId: string; toPublicationId: string; steps: string[]; userId: string | null },
): Promise<CopyResult> {
  const { from, to } = await pair(db, args.accountId, args.fromPublicationId, args.toPublicationId);
  const picks = stepPicker(args.steps);
  const loose = args.steps.some((s) => s.trim().toLowerCase() === SIN_PASO);
  const ready = await finishedEdits(db, from.productId);
  const marks = new Map((await db.photoEdit.findMany({ where: { productId: from.productId, archivedAt: null }, select: { id: true, shootStepId: true } })).map((e) => [e.id, e.shootStepId]));
  const own = [...new Set(ready.flatMap((e) => (e.step && isOwnStep(e.step.title) ? [e.step.title] : [])))];
  const wanted = ready.filter((e) => (e.step ? picks(e.step.title) : loose));
  if (wanted.length === 0) throw new PhotoCopyError('La publicación de origen no tiene fotos listas en esos pasos.');
  const done = new Set(
    (await db.photoEdit.findMany({ where: { productId: to.productId, archivedAt: null, copiedFromId: { in: wanted.map((e) => e.id) } }, select: { copiedFromId: true } })).map((e) => e.copiedFromId),
  );
  const todo = wanted.filter((e) => !done.has(e.id));
  const copied: CopiedPhoto[] = [];
  if (todo.length > 0) {
    const owner = await photoOwner(db, to.productId);
    await withDriveToken(db, async (token, email) => {
      const folder = await photoFolderId(db, token, email, owner, 'originales');
      for (const e of todo) {
        const fileId = driveIdOf(e.file.url);
        if (!fileId) throw new PhotoCopyError(`${e.file.name}: el archivo no está en el Drive, no se puede copiar.`);
        const ext = e.file.name.match(/\.[^.]+$/)?.[0] ?? '.jpg';
        const file = await copyFile(token, fileId, { to: folder, name: `${baseName(e.file.name)} · de ${from.product.name}${ext}` });
        const edit = await addDriveOriginal(db, {
          productId: to.productId,
          file,
          userId: args.userId,
          asIs: true,
          shot: { shootStepId: marks.get(e.id) ?? null, variantKey: null, variantLabel: null },
        });
        await db.photoEdit.update({ where: { id: edit.id }, data: { copiedFromId: e.id, copiedFromFile: e.file.url, width: e.size?.width ?? null, height: e.size?.height ?? null } });
        copied.push({ from: e.id, to: edit.id, step: e.step?.title ?? null });
      }
    });
    await db.channelSyncChange.create({
      data: {
        publicationId: to.id,
        field: 'photos',
        kind: 'COPIED_FROM_PRODUCT',
        message: `${copied.length} ${copied.length === 1 ? 'foto copiada' : 'fotos copiadas'} de ${from.product.name}: ${[...new Set(copied.map((c) => c.step ?? 'sin paso'))].join(', ')}.`,
        userId: args.userId,
      },
    });
  }
  // Quedan elegidas en las publicaciones del producto, en el lugar de su paso.
  const placed = todo.length > 0 ? await placeShotPhotos(db, to.productId) : 0;
  return { copied, already: wanted.length - todo.length, own, fromProduct: from.product.name, placed };
}

/** Pasa al producto de destino unas fotos que quedaron en otro, con su paso del protocolo. */
export async function movePhotosToProduct(
  db: PrismaClient,
  args: { accountId: string; fromPublicationId: string; toPublicationId: string; editIds: string[]; userId: string | null },
): Promise<{ moved: { id: string; step: string | null }[]; fromProduct: string; placed: number }> {
  const { from, to } = await pair(db, args.accountId, args.fromPublicationId, args.toPublicationId);
  const ids = [...new Set(args.editIds)];
  const edits = await db.photoEdit.findMany({ where: { id: { in: ids }, productId: from.productId, archivedAt: null }, select: { id: true, shootStep: { select: { title: true } } } });
  const missing = ids.filter((id) => !edits.some((e) => e.id === id));
  if (missing.length > 0) throw new PhotoCopyError(`No están entre las fotos del producto de origen: ${missing.map((id) => `corregida:${id}`).join(', ')}.`);
  await db.$transaction(async (tx) => {
    let position = (await tx.photoEdit.aggregate({ where: { productId: to.productId }, _max: { position: true } }))._max.position ?? -1;
    for (const id of ids) {
      // Sin medida: las del otro producto no valen acá. Vuelve a sumarse sola a las publicaciones.
      await tx.photoEdit.update({ where: { id }, data: { productId: to.productId, position: ++position, variantKey: null, variantLabel: null, shot: true, placedAt: null } });
    }
    await tx.channelSyncChange.create({
      data: {
        publicationId: to.id,
        field: 'photos',
        kind: 'MOVED_FROM_PRODUCT',
        message: `${ids.length} ${ids.length === 1 ? 'foto pasada' : 'fotos pasadas'} desde ${from.product.name}: ${edits.map((e) => e.shootStep?.title ?? 'sin paso').join(', ')}.`,
        userId: args.userId,
      },
    });
  });
  // Los finales cambian de carpeta en el Drive. Si falla, las fotos igual quedaron pasadas.
  for (const productId of [to.productId, from.productId]) {
    await syncCorrected(db, productId).catch((e) => console.error('No se pudo ordenar la carpeta Corregidas', productId, e instanceof Error ? e.message : e));
  }
  const placed = await placeShotPhotos(db, to.productId);
  return { moved: edits.map((e) => ({ id: e.id, step: e.shootStep?.title ?? null })), fromProduct: from.product.name, placed };
}
