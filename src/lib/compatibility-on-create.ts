import type { PrismaClient } from '@/generated/prisma/client';
import { auditAccountCompatibilities } from '@/lib/compatibilities';
import { loadedVehicleCount } from '@/lib/compatibility-gap';
import { pushCompatibilities } from '@/lib/compatibility-push';

// Al crear una publicación en el canal: si la ficha tiene compatibilidades,
// se suben en el mismo momento, con la lógica de siempre (auditar y después
// agregar lo que falta, sin borrar nada). Nunca corta la creación: si no
// llega o el canal falla, lo dice y queda para subir después. Recibe la base
// por parámetro para poder probarlo.

type Db = PrismaClient;

export type CompatibilitiesOnCreate = {
  // Cuántas líneas de compatibilidades tiene la ficha.
  fichaLines: number;
  // Los vehículos que quedaron cargados en el canal en cada publicación creada. null: no se pudo leer.
  loaded: { publicationId: string; externalId: string | null; vehicles: number | null }[];
  // Si se llegó a auditar y a mandar lo que faltaba.
  done: boolean;
  // Las líneas de la ficha que quedaron a revisar: esas no se suben solas.
  toReview: number;
  note: string;
};

const CREATED_AUDIT_MS = 12_000;
const CREATED_PUSH_MS = 15_000;

/** Sube las compatibilidades de la ficha a las publicaciones recién creadas y dice cuántos vehículos quedaron. */
export async function loadCompatibilitiesOnCreate(db: Db, args: { accountId: string; publicationIds: string[] }): Promise<CompatibilitiesOnCreate> {
  const pubs = await db.publication.findMany({
    where: { id: { in: args.publicationIds }, product: { accountId: args.accountId }, externalId: { not: null } },
    select: { id: true, externalId: true, product: { select: { _count: { select: { compatibilities: true } } } } },
  });
  const fichaLines = pubs[0]?.product._count.compatibilities ?? 0;
  const counts = async () => {
    const rows = await db.publicationCompatibility.findMany({ where: { publicationId: { in: pubs.map((p) => p.id) } }, select: { publicationId: true, vehicles: true } });
    return pubs.map((p) => {
      const row = rows.find((r) => r.publicationId === p.id);
      return { publicationId: p.id, externalId: p.externalId, vehicles: row ? loadedVehicleCount(row.vehicles) : null };
    });
  };
  if (pubs.length === 0 || fichaLines === 0) {
    return { fichaLines, loaded: pubs.map((p) => ({ publicationId: p.id, externalId: p.externalId, vehicles: null })), done: false, toReview: 0, note: 'La ficha no tiene compatibilidades: no se cargó ningún vehículo en el canal.' };
  }
  const ids = pubs.map((p) => p.id);
  try {
    // La auditoría de lo recién creado: qué sale de la ficha y qué tiene el canal.
    const audit = await auditAccountCompatibilities(db, { accountId: args.accountId, publicationIds: ids, exact: true, budgetMs: CREATED_AUDIT_MS });
    const toReview = audit.fichas.flatMap((f) => f.lineas).filter((l) => l.estado === 'a revisar').length;
    if (audit.quedan.length > 0 || audit.salteadas.length > 0) {
      return { fichaLines, loaded: await counts(), done: false, toReview, note: `No se llegó a revisar las compatibilidades en el canal${audit.salteadas[0] ? `: ${audit.salteadas[0].motivo}` : ''}. Quedan por subir: audit_compatibilities y después push_compatibilities.` };
    }
    // Solo se agrega lo que falta: en una publicación nueva no hay nada para borrar.
    const push = await pushCompatibilities(db, { accountId: args.accountId, publicationIds: ids, exact: true, addOnly: true, budgetMs: CREATED_PUSH_MS });
    const loaded = await counts();
    const failed = push.subidas.filter((x) => x.resultado === 'rechazado' || x.resultado === 'error');
    const left = push.quedan.length > 0 || push.subidas.some((x) => x.resultado === 'en parte');
    const total = loaded.reduce((n, x) => n + (x.vehicles ?? 0), 0);
    const review = toReview > 0 ? ` ${toReview} ${toReview === 1 ? 'línea de la ficha quedó' : 'líneas de la ficha quedaron'} a revisar y no se subieron: miralas con audit_compatibilities.` : '';
    if (failed.length > 0) return { fichaLines, loaded, done: false, toReview, note: `El canal no aceptó las compatibilidades: ${failed[0].motivo ?? failed[0].rechazos?.[0] ?? 'sin motivo'}. Quedan por subir con push_compatibilities.${review}` };
    if (left) return { fichaLines, loaded, done: false, toReview, note: `Se subió una parte de las compatibilidades: seguí con push_compatibilities.${review}` };
    return {
      fichaLines,
      loaded,
      done: true,
      toReview,
      note: total > 0 ? `Compatibilidades cargadas en el canal.${review}` : `No quedó ningún vehículo cargado en el canal: las líneas de la ficha no se pudieron traducir al catálogo de vehículos.${review}`,
    };
  } catch (e) {
    console.error('No se pudieron subir las compatibilidades de la publicación recién creada', e instanceof Error ? e.message : e);
    return { fichaLines, loaded: await counts().catch(() => []), done: false, toReview: 0, note: 'No se pudieron subir las compatibilidades en este momento. Quedan por subir: audit_compatibilities y después push_compatibilities.' };
  }
}
