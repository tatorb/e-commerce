import { Prisma, type PrismaClient } from '@/generated/prisma/client';
import { parseMedia, type PhotoRef } from '@/domain/media';
import { copyFile, driveIdOf, withDriveToken } from './drive';
import { finishedEdits } from './media';
import { baseName, photoFolderId, photoOwner } from './photo-files';
import { addDriveOriginal } from './photos';

// Las fotos de producto de un combo. El protocolo del combo tiene pasos "Foto de producto":
// cada uno trae la foto de un paso del protocolo de los productos que forman el combo. Acá
// se arma qué fotos le tocan, se copian las que faltan, se cambian las que el producto
// rehízo y se sacan las que ya no van. Corre al terminar una foto de un producto o del
// combo, en la tarea de cada hora y cuando se pide.

type Db = PrismaClient;

export type ComboPhotoPlan = {
  comboId: string;
  comboName: string;
  // Los protocolos del combo que tienen pasos Foto de producto.
  protocols: string[];
  // Las que hay que copiar: de qué foto de qué producto, para qué paso del combo.
  add: { stepId: string; stepTitle: string; fromEditId: string; fromFile: string; fromName: string; productId: string; productName: string; replaces: string | null }[];
  // Las copias que ya no van: el producto ya no forma el combo, el paso se sacó o la foto ya no está.
  remove: { editId: string; stepTitle: string | null }[];
  // Las que ya están como tienen que estar.
  kept: number;
  // Lo que falta sacar: el producto usa ese protocolo y todavía no tiene la foto de ese paso.
  missing: { stepTitle: string; sourceTitle: string; productName: string }[];
};

/** Qué fotos de producto le tocan a un combo y qué cambia contra las que tiene. Null si no es un combo con pasos Foto de producto. */
export async function comboPhotoPlan(db: Db, comboId: string): Promise<ComboPhotoPlan | null> {
  const combo = await db.product.findUnique({
    where: { id: comboId },
    select: {
      id: true,
      name: true,
      accountId: true,
      productType: true,
      comboItems: { orderBy: { position: 'asc' }, select: { product: { select: { id: true, name: true, productType: true } } } },
    },
  });
  if (!combo || combo.comboItems.length === 0) return null;
  // El protocolo del combo: el de su tipo de producto y los que ya se usaron para sacarle fotos.
  const used = await db.photoEdit.findMany({ where: { productId: comboId, archivedAt: null, copiedFromId: null, shootStepId: { not: null } }, select: { shootStep: { select: { protocolId: true } } } });
  const steps = await db.shootStep.findMany({
    where: {
      kind: 'PRODUCT',
      archivedAt: null,
      sourceStepId: { not: null },
      sourceStep: { archivedAt: null },
      protocol: {
        accountId: combo.accountId,
        archivedAt: null,
        OR: [...(combo.productType ? [{ productType: combo.productType }] : []), { id: { in: [...new Set(used.flatMap((u) => (u.shootStep ? [u.shootStep.protocolId] : [])))] } }],
      },
    },
    orderBy: [{ protocol: { position: 'asc' } }, { position: 'asc' }],
    select: { id: true, title: true, sourceStepId: true, protocol: { select: { name: true } }, sourceStep: { select: { title: true, protocolId: true, protocol: { select: { productType: true } } } } },
  });
  if (steps.length === 0) return null;
  const stepIds = new Set(steps.map((s) => s.id));
  const copies = await db.photoEdit.findMany({
    where: { productId: comboId, archivedAt: null, copiedFromId: { not: null }, shootStep: { kind: 'PRODUCT' } },
    select: { id: true, shootStepId: true, copiedFromId: true, copiedFromFile: true, shootStep: { select: { title: true } } },
  });
  const plan: ComboPhotoPlan = { comboId, comboName: combo.name, protocols: [...new Set(steps.map((s) => s.protocol.name))], add: [], remove: [], kept: 0, missing: [] };
  const wanted = new Set<string>();
  for (const { product } of combo.comboItems) {
    const ready = await finishedEdits(db, product.id);
    const marks = new Map((await db.photoEdit.findMany({ where: { productId: product.id, archivedAt: null }, select: { id: true, shootStepId: true } })).map((e) => [e.id, e.shootStepId]));
    const fromProtocols = new Set((await db.photoEdit.findMany({ where: { productId: product.id, archivedAt: null, shootStepId: { not: null } }, select: { shootStep: { select: { protocolId: true } } } })).flatMap((e) => (e.shootStep ? [e.shootStep.protocolId] : [])));
    for (const step of steps) {
      const source = step.sourceStep!;
      const photos = ready.filter((e) => marks.get(e.id) === step.sourceStepId);
      // De dos fotos del mismo paso, cada una va: son las que el producto tiene en ese paso.
      for (const e of photos) {
        const have = copies.filter((c) => c.shootStepId === step.id && c.copiedFromId === e.id);
        const same = have.find((c) => c.copiedFromFile === e.file.url);
        if (same) {
          wanted.add(same.id);
          plan.kept++;
          continue;
        }
        // La foto del producto se rehízo: la copia vieja se cambia por la nueva, en su mismo lugar.
        plan.add.push({ stepId: step.id, stepTitle: step.title, fromEditId: e.id, fromFile: e.file.url, fromName: e.file.name, productId: product.id, productName: product.name, replaces: have[0]?.id ?? null });
        if (have[0]) wanted.add(have[0].id);
      }
      // Le falta: el producto es del protocolo de ese paso y todavía no tiene la foto.
      const expected = (source.protocol.productType !== null && source.protocol.productType === product.productType) || fromProtocols.has(source.protocolId);
      if (photos.length === 0 && expected) plan.missing.push({ stepTitle: step.title, sourceTitle: source.title, productName: product.name });
    }
  }
  for (const c of copies) {
    if (!wanted.has(c.id) || !c.shootStepId || !stepIds.has(c.shootStepId)) plan.remove.push({ editId: c.id, stepTitle: c.shootStep?.title ?? null });
  }
  return plan;
}

export type ComboPhotoResult = { plan: ComboPhotoPlan; added: number; replaced: number; removed: number };

/** Deja las fotos de producto del combo como tienen que estar. Devuelve qué cambió, o null si no es un combo con esos pasos. */
export async function syncComboPhotos(db: Db, comboId: string, opts: { userId?: string | null } = {}): Promise<ComboPhotoResult | null> {
  const plan = await comboPhotoPlan(db, comboId);
  if (!plan) return null;
  if (plan.add.length === 0 && plan.remove.length === 0) return { plan, added: 0, replaced: 0, removed: 0 };
  const now = new Date();
  // La copia nueva de cada vieja, para ponerla en su mismo lugar en las publicaciones.
  const swaps = new Map<string, string>();
  if (plan.add.length > 0) {
    const owner = await photoOwner(db, comboId);
    await withDriveToken(db, async (token, email) => {
      const folder = await photoFolderId(db, token, email, owner, 'originales');
      for (const a of plan.add) {
        const fileId = driveIdOf(a.fromFile);
        if (!fileId) continue;
        const ext = a.fromName.match(/\.[^.]+$/)?.[0] ?? '.jpg';
        const file = await copyFile(token, fileId, { to: folder, name: `${baseName(a.fromName)} · de ${a.productName}${ext}` });
        const source = await db.photoEdit.findUnique({ where: { id: a.fromEditId }, select: { width: true, height: true } });
        const edit = await addDriveOriginal(db, { productId: comboId, file, userId: opts.userId ?? null, asIs: true, shot: { shootStepId: a.stepId, variantKey: null, variantLabel: null } });
        await db.photoEdit.update({ where: { id: edit.id }, data: { copiedFromId: a.fromEditId, copiedFromFile: a.fromFile, width: source?.width ?? null, height: source?.height ?? null, ...(a.replaces ? { placedAt: now } : {}) } });
        if (a.replaces) swaps.set(a.replaces, edit.id);
      }
    });
  }
  const gone = [...new Set([...plan.remove.map((r) => r.editId), ...swaps.keys()])];
  const pubs = await db.publication.findMany({ where: { productId: comboId }, orderBy: { createdAt: 'asc' }, select: { id: true, media: true } });
  await db.$transaction(async (tx) => {
    if (gone.length > 0) await tx.photoEdit.updateMany({ where: { id: { in: gone } }, data: { archivedAt: now } });
    for (const pub of pubs) {
      const media = parseMedia(pub.media);
      if (!media || !media.some((r) => r.kind === 'edit' && gone.includes(r.editId))) continue;
      const next: PhotoRef[] = media.flatMap((r): PhotoRef[] => {
        if (r.kind !== 'edit' || !gone.includes(r.editId)) return [r];
        const to = swaps.get(r.editId);
        return to ? [{ ...r, editId: to }] : [];
      });
      // Sin ninguna foto elegida, vuelve a seguir a las del canal.
      await tx.publication.update({ where: { id: pub.id }, data: { media: next.length > 0 ? (next as Prisma.InputJsonValue) : Prisma.DbNull } });
    }
    if (pubs[0]) {
      const from = [...new Set(plan.add.map((a) => a.productName))];
      const parts = [
        plan.add.length - swaps.size > 0 ? `${plan.add.length - swaps.size} de producto sumadas` : '',
        swaps.size > 0 ? `${swaps.size} cambiadas por la que se rehízo` : '',
        plan.remove.length > 0 ? `${plan.remove.length} sacadas porque ya no van` : '',
      ].filter(Boolean);
      await tx.channelSyncChange.create({
        data: { publicationId: pubs[0].id, field: 'photos', kind: 'COPIED_FROM_PRODUCT', message: `Fotos de producto del combo: ${parts.join(', ')}${from.length > 0 ? `. De ${from.join(', ')}` : ''}.`, userId: opts.userId ?? null },
      });
    }
  });
  return { plan, added: plan.add.length - swaps.size, replaced: swaps.size, removed: plan.remove.length };
}

/** El producto y los combos que arma: los que pueden cambiar cuando una foto suya queda lista. */
export async function combosTouchedBy(db: Db, productId: string): Promise<string[]> {
  const rows = await db.comboItem.findMany({ where: { OR: [{ productId }, { comboId: productId }] }, select: { comboId: true } });
  return [...new Set(rows.map((r) => r.comboId))];
}

/** Los combos de las cuentas que tienen algún paso Foto de producto, para la tarea de cada hora. */
export async function combosWithProductSteps(db: Db): Promise<string[]> {
  const accounts = await db.shootProtocol.findMany({ where: { archivedAt: null, steps: { some: { kind: 'PRODUCT', archivedAt: null } } }, distinct: ['accountId'], select: { accountId: true } });
  if (accounts.length === 0) return [];
  const rows = await db.product.findMany({ where: { accountId: { in: accounts.map((a) => a.accountId) }, comboItems: { some: {} } }, orderBy: { updatedAt: 'desc' }, take: 500, select: { id: true } });
  return rows.map((r) => r.id);
}
