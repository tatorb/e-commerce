import type { PrismaClient } from '@/generated/prisma/client';
import type { HeldMeasure } from '@/domain/pipeline';
import { createChecks, CreateError } from '@/lib/channel-create';

// Las medidas que quedan sin publicar a propósito. Regla de los productos
// nuevos: no se publica la medida que no tiene stock para una unidad de venta
// ni la que no tiene fotos propias. Su familia se puede marcar como corregida
// igual; la medida queda en la app, sin archivar, y cuando ya se puede
// publicar sale una tarea que lo avisa. Recibe la base por parámetro para poder probarlo.

type Db = PrismaClient;

/** De las medidas de la familia que faltan crear, las que hoy no se crean, con el motivo. */
export async function heldMeasures(db: Db, args: { accountId: string; publicationId: string }): Promise<HeldMeasure[]> {
  try {
    const info = await createChecks(db, args);
    return info.measures.flatMap((m) => (m.id && m.notReady.length > 0 ? [{ id: m.id, label: m.label, why: m.notReady.join(' ') }] : []));
  } catch (e) {
    if (e instanceof CreateError) return [];
    throw e;
  }
}

/**
 * En la tarea de cada hora: las pendientes que ya están publicadas dejan de estarlo, y por las que ya tienen stock
 * para una unidad de venta y fotos propias sale una tarea, una sola vez, para publicarlas.
 */
export async function heldMeasuresPass(db: Db, opts: { budgetMs?: number } = {}): Promise<{ ready: number; published: number }> {
  const started = Date.now();
  const published = await db.publication.updateMany({ where: { publishHeldAt: { not: null }, externalId: { not: null } }, data: { publishHeldAt: null, publishHeldWhy: null, publishHeldTaskId: null } });
  const rows = await db.publication.findMany({
    where: { publishHeldAt: { not: null }, publishHeldTaskId: null, externalId: null, archivedAt: null },
    orderBy: { publishHeldAt: 'asc' },
    select: { id: true, product: { select: { accountId: true, name: true } } },
  });
  let ready = 0;
  for (const p of rows) {
    if (opts.budgetMs !== undefined && Date.now() - started > opts.budgetMs) break;
    let info;
    try {
      info = await createChecks(db, { accountId: p.product.accountId, publicationId: p.id });
    } catch {
      continue;
    }
    const mine = info.measures.find((m) => m.id === p.id);
    if (!mine) continue;
    if (mine.notReady.length > 0) {
      // El motivo de ahora, por si cambió: por ejemplo ya tiene stock y le siguen faltando las fotos.
      await db.publication.update({ where: { id: p.id }, data: { publishHeldWhy: mine.notReady.join(' ') } });
      continue;
    }
    const task = await db.task.create({
      data: {
        accountId: p.product.accountId,
        title: `Publicar la medida ${mine.label} de ${p.product.name}`,
        description: `La medida ${mine.label} había quedado sin publicar porque no tenía stock para una unidad de venta o fotos propias. Ya tiene las dos cosas: se puede crear en el canal, en la misma familia, con create_in_channel y medidas, o desde el paso Publicación.`,
        publications: { create: [{ publicationId: p.id }] },
      },
      select: { id: true },
    });
    await db.publication.update({ where: { id: p.id }, data: { publishHeldTaskId: task.id, publishHeldWhy: 'Ya tiene stock y fotos propias: se puede publicar.' } });
    ready++;
  }
  return { ready, published: published.count };
}
