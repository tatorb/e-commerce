import type { PrismaClient } from '@/generated/prisma/client';
import { isInternalAttribute } from '@/domain/attribute-values';
import { parseNameValueList } from '@/domain/name-value';

// Limpia de los datos de catálogo guardados en la app los datos internos del
// canal: el empaque que calcula el canal y sus datos propios, que quedaron de
// importaciones viejas o de copiar datos entre publicaciones. No son campos de
// ninguna categoría y el canal no los acepta. Solo toca la app, nunca el canal.
// Recibe la base por parámetro para poder probarlo.

type Db = PrismaClient;

export type InternalDataClean = {
  publications: number;
  values: number;
  // Cuántas publicaciones tienen cada dato.
  byName: { name: string; publications: number }[];
  examples: { id: string; externalId: string | null; title: string | null; names: string[] }[];
};

/** Qué datos internos del canal hay guardados en la app. dryRun false: además los borra de la app. */
export async function cleanInternalCatalogData(db: Db, args: { accountId: string; dryRun: boolean }): Promise<InternalDataClean> {
  const rows = await db.publication.findMany({ where: { product: { accountId: args.accountId } }, select: { id: true, externalId: true, title: true, attributes: true } });
  const out: InternalDataClean = { publications: 0, values: 0, byName: [], examples: [] };
  const counts = new Map<string, number>();
  for (const r of rows) {
    const list = parseNameValueList(r.attributes);
    const internal = list.filter((a) => isInternalAttribute(a.name));
    if (internal.length === 0) continue;
    out.publications++;
    out.values += internal.length;
    for (const a of internal) counts.set(a.name, (counts.get(a.name) ?? 0) + 1);
    if (out.examples.length < 10) out.examples.push({ id: r.id, externalId: r.externalId, title: r.title, names: internal.map((a) => a.name) });
    // La comparación con el canal ya no los cuenta: sacarlos no cambia en qué está la publicación.
    if (!args.dryRun) await db.publication.update({ where: { id: r.id }, data: { attributes: list.filter((a) => !isInternalAttribute(a.name)) } });
  }
  out.byName = [...counts.entries()].map(([name, publications]) => ({ name, publications })).sort((a, b) => b.publications - a.publications);
  return out;
}
