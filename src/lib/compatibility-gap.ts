import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { norm } from '@/domain/compatibilities';

// Las publicaciones que están en el canal sin ningún vehículo cargado aunque
// la ficha de su producto tiene compatibilidades: el canal las puede frenar.
// Sale de la última lectura de compatibilidades guardada, sin pedir nada al
// canal. Recibe la base por parámetro para poder probarlo. No trae nada del
// servidor: lo usa el pipeline, que también se carga en la pantalla.

type Db = PrismaClient | Prisma.TransactionClient;

/** Cuántos vehículos tiene cargados en el canal, contando los de la publicación, los del producto del canal y los que cargó el canal. */
export function loadedVehicleCount(vehicles: unknown): number {
  type Vehicle = { vehicleId?: string | null; name: string; byChannel?: boolean; total?: number | null };
  const v = (vehicles ?? {}) as { listing?: Vehicle[] | null; product?: Vehicle[] | null };
  // Lo de la publicación y lo del producto del canal, sin repetir (como mergeLoaded).
  const out: Vehicle[] = [];
  for (const x of [...(v.listing ?? []), ...(v.product ?? [])]) {
    if (!out.some((o) => (x.vehicleId && o.vehicleId ? o.vehicleId === x.vehicleId : norm(o.name) === norm(x.name) && Boolean(o.byChannel) === Boolean(x.byChannel)))) out.push(x);
  }
  return out.reduce((n, x) => n + (x.byChannel ? Math.max(1, x.total ?? 1) : 1), 0);
}

/** El motivo, cuando ninguna línea de la ficha se puede llevar al catálogo de vehículos del canal. */
export const NO_VEHICLES_IN_CHANNEL = 'el canal no tiene estos vehículos';

/**
 * Si la última auditoría dice que no hay nada que se pueda subir: todas las
 * líneas de la ficha quedaron "a revisar" porque la marca o el modelo no están
 * en el catálogo de vehículos del canal (o a la línea le falta el modelo), y
 * al menos una es por el catálogo. Si alguna línea se pudo traducir, no. Sin
 * auditoría, no se sabe.
 */
export function channelLacksVehicles(audit: unknown): boolean {
  const lines = audit && typeof audit === 'object' && !Array.isArray(audit) ? (audit as { lines?: unknown }).lines : null;
  if (!Array.isArray(lines) || lines.length === 0) return false;
  let byCatalog = 0;
  for (const l of lines) {
    const line = l as { estado?: unknown; motivo?: unknown };
    if (line?.estado !== 'a revisar' || typeof line.motivo !== 'string') return false;
    if (/no está en el catálogo/i.test(line.motivo)) byCatalog++;
    else if (!/^Falta (el modelo|la marca)/i.test(line.motivo)) return false;
  }
  return byCatalog > 0;
}

export type CompatibilityGap = {
  publicationId: string;
  externalId: string;
  title: string | null;
  productId: string;
  productName: string;
  brand: string | null;
  channelStatus: string;
  pipelineStatus: string;
  pipelineStep: string | null;
  // Cuántas líneas de compatibilidades tiene la ficha.
  fichaLines: number;
  // null: la app nunca leyó sus compatibilidades del canal, así que no se sabe.
  loaded: number | null;
  readAt: Date | null;
  // El canal no tiene estos vehículos en su catálogo: no hay nada que se pueda subir, así que no es un pendiente.
  unavailable: boolean;
};

/** Lo que le falta, en una frase. */
export function gapText(g: Pick<CompatibilityGap, 'loaded' | 'fichaLines'> & { unavailable?: boolean }, channelName: string): string {
  if (g.unavailable) {
    return `No aplica: ${NO_VEHICLES_IN_CHANNEL}. Las ${g.fichaLines === 1 ? 'línea' : `${g.fichaLines} líneas`} de compatibilidades de la ficha no se pueden cargar en ${channelName} porque la marca o el modelo no están en su catálogo de vehículos. No hay nada para subir.`;
  }
  const ficha = `la ficha tiene ${g.fichaLines} ${g.fichaLines === 1 ? 'línea' : 'líneas'} de compatibilidades`;
  return g.loaded === null
    ? `No se sabe cuántos vehículos tiene cargados en ${channelName}: ${ficha} y la app todavía no las leyó del canal. Corré audit_compatibilities.`
    : `En ${channelName} tiene 0 vehículos cargados y ${ficha}. Subilas con audit_compatibilities y después push_compatibilities.`;
}

/**
 * Las publicaciones vivas de la cuenta (o solo esas) con ficha con compatibilidades y sin vehículos cargados en el
 * canal, o sin leer. Las finalizadas, las eliminadas y las que todavía no están publicadas no cuentan.
 */
export async function compatibilityGaps(
  db: Db,
  // includeUnavailable: false deja afuera las que no tienen nada que se pueda subir porque el canal no tiene esos vehículos.
  args: { accountId: string; publicationIds?: string[]; includeUnread?: boolean; includeUnavailable?: boolean },
): Promise<CompatibilityGap[]> {
  const rows = await db.publication.findMany({
    where: {
      product: { accountId: args.accountId, compatibilities: { some: {} } },
      externalId: { not: null },
      channelStatus: { notIn: ['CLOSED', 'DELETED', 'UNPUBLISHED'] },
      ...(args.publicationIds ? { id: { in: args.publicationIds } } : {}),
    },
    select: {
      id: true,
      externalId: true,
      title: true,
      channelStatus: true,
      pipelineStatus: true,
      pipelineStep: true,
      productId: true,
      product: { select: { name: true, brand: true, _count: { select: { compatibilities: true } } } },
      compatibility: { select: { readAt: true, vehicles: true, audit: true } },
    },
    orderBy: [{ product: { name: 'asc' } }, { externalId: 'asc' }],
  });
  const out: CompatibilityGap[] = [];
  for (const r of rows) {
    const loaded = r.compatibility ? loadedVehicleCount(r.compatibility.vehicles) : null;
    if (loaded !== null && loaded > 0) continue;
    if (loaded === null && args.includeUnread === false) continue;
    const unavailable = loaded !== null && channelLacksVehicles(r.compatibility?.audit);
    if (unavailable && args.includeUnavailable === false) continue;
    out.push({
      publicationId: r.id,
      externalId: r.externalId!,
      title: r.title,
      productId: r.productId,
      productName: r.product.name,
      brand: r.product.brand,
      channelStatus: r.channelStatus,
      pipelineStatus: r.pipelineStatus,
      pipelineStep: r.pipelineStatus === 'IN_PIPELINE' ? r.pipelineStep : null,
      fichaLines: r.product._count.compatibilities,
      loaded,
      readAt: r.compatibility?.readAt ?? null,
      unavailable,
    });
  }
  return out;
}
