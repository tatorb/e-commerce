import type { PrismaClient } from '@/generated/prisma/client';
import { removeFromPipeline } from '@/domain/pipeline';
import { measuresOf } from './media';

// Archivar una publicación de la app que nunca se publicó en el canal y ya no
// va, por ejemplo porque su medida se sacó de la ficha. Sale de su familia,
// sale del pipeline y queda en el historial. Una que tiene código en el canal
// no se archiva: esa se finaliza o se elimina allá. Recibe la base por
// parámetro para poder probarlo.

type Db = PrismaClient;

export class ArchiveError extends Error {}

export type ArchivePlan = {
  id: string;
  title: string | null;
  product: string;
  measure: string | null;
  // La medida a la que apuntaba ya no está en la ficha.
  measureGone: boolean;
  inFamily: boolean;
  // Es la principal de su familia: la familia pasa a otra medida, o se deshace si era la única.
  familyLead: boolean;
  pipeline: string;
  blocked: string | null;
};

async function load(db: Db, accountId: string, publicationId: string) {
  const p = await db.publication.findFirst({
    where: { id: publicationId, product: { accountId } },
    select: {
      id: true,
      title: true,
      externalId: true,
      variantKey: true,
      familyId: true,
      mainOptionId: true,
      archivedAt: true,
      pipelineStatus: true,
      pipelineStep: true,
      product: { select: { name: true, variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } },
      family: { select: { id: true, leadId: true, members: { orderBy: { createdAt: 'asc' }, select: { id: true, mainOptionId: true, externalId: true } } } },
      _count: { select: { saleOptions: true } },
    },
  });
  if (!p) throw new ArchiveError('La publicación no es de esta cuenta.');
  return p;
}

/** Qué pasaría al archivarla, sin cambiar nada. */
export async function archivePlan(db: Db, args: { accountId: string; publicationId: string }): Promise<ArchivePlan> {
  const p = await load(db, args.accountId, args.publicationId);
  const measures = measuresOf(p.product.variants);
  const mine = p.variantKey ? (measures.find((m) => m.key === p.variantKey) ?? null) : null;
  const blocked = p.externalId
    ? `Tiene código en el canal (${p.externalId}): no se archiva. Si ya no va, se finaliza con set_publication_status o se elimina con delete_publication_in_channel.`
    : p.archivedAt
      ? 'Ya está archivada.'
      : p._count.saleOptions > 0
        ? 'Tiene otras opciones de venta que cuelgan de ella: archivá o mové esas primero.'
        : null;
  return {
    id: p.id,
    title: p.title,
    product: p.product.name,
    measure: mine?.label ?? null,
    measureGone: Boolean(p.variantKey) && !mine,
    inFamily: Boolean(p.familyId),
    familyLead: p.family?.leadId === p.id,
    pipeline: p.pipelineStatus,
    blocked,
  };
}

/** La archiva: fuera de su familia y del pipeline, con el motivo en el historial. */
export async function archiveUnpublished(db: Db, args: { accountId: string; publicationId: string; why?: string | null; userId: string | null; now?: Date }): Promise<ArchivePlan> {
  const plan = await archivePlan(db, args);
  if (plan.blocked) throw new ArchiveError(plan.blocked);
  const now = args.now ?? new Date();
  const why = args.why?.trim().slice(0, 300) || (plan.measureGone ? 'Su medida ya no está en la ficha.' : 'Ya no va.');
  await db.$transaction(async (tx) => {
    const p = await tx.publication.findUniqueOrThrow({ where: { id: plan.id }, select: { familyId: true, pipelineStatus: true, pipelineStep: true, externalId: true, family: { select: { id: true, leadId: true, members: { orderBy: { createdAt: 'asc' }, select: { id: true, mainOptionId: true } } } } } });
    // Se publicó mientras tanto: no se archiva.
    if (p.externalId) throw new ArchiveError(`Tiene código en el canal (${p.externalId}): no se archiva.`);
    if (p.family) {
      const others = p.family.members.filter((m) => m.id !== plan.id);
      // Si era la principal, la familia pasa a otra medida. Si era la única, la familia se deshace.
      if (p.family.leadId === plan.id) {
        const next = others.find((m) => !m.mainOptionId) ?? others[0] ?? null;
        await tx.listingFamily.update({ where: { id: p.family.id }, data: { leadId: next?.id ?? null } });
      }
      await tx.publication.update({ where: { id: plan.id }, data: { familyId: null } });
      if (others.length === 0) await tx.listingFamily.delete({ where: { id: p.family.id } });
    }
    // Sola, ya fuera de la familia: sale del pipeline si estaba.
    if (p.pipelineStatus === 'IN_PIPELINE' && p.pipelineStep) {
      await removeFromPipeline(tx, { publicationId: plan.id, expected: p.pipelineStep, userId: args.userId, reason: 'NOT_WORTH', now });
    } else if (p.pipelineStatus !== 'DISCARDED') {
      await tx.publication.update({ where: { id: plan.id }, data: { pipelineStatus: 'DISCARDED', pipelineRemoval: 'NOT_WORTH', pipelineStep: null } });
    }
    await tx.publication.update({ where: { id: plan.id }, data: { archivedAt: now, archivedWhy: why, mainOptionId: null } });
    await tx.channelSyncChange.create({ data: { publicationId: plan.id, field: 'publication', kind: 'ARCHIVED', message: `Se archivó: nunca se publicó en el canal. ${why}`, userId: args.userId } });
  });
  return plan;
}

/** Las publicaciones sin publicar del producto que apuntan a una medida que ya no está en la ficha. */
export async function danglingUnpublished(db: Db, productId: string): Promise<{ id: string; title: string | null; inFamily: boolean; measureWas: string | null }[]> {
  const product = await db.product.findUniqueOrThrow({
    where: { id: productId },
    select: { variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } }, publications: { where: { externalId: null, archivedAt: null, OR: [{ variantKey: { not: null } }, { familyId: { not: null } }] }, orderBy: { createdAt: 'asc' }, select: { id: true, title: true, familyId: true, variantKey: true } } },
  });
  const keys = new Set(measuresOf(product.variants).map((m) => m.key));
  // Apunta a una medida que ya no está, o quedó en una familia sin medida.
  return product.publications.filter((p) => (p.variantKey ? !keys.has(p.variantKey) : Boolean(p.familyId) && keys.size >= 2)).map((p) => ({ id: p.id, title: p.title, inFamily: Boolean(p.familyId), measureWas: p.variantKey }));
}
