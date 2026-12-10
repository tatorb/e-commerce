import { buyerPieces, priceForPieces } from '@/domain/pieces';
import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { finalPriceOf } from '@/domain/pricing';
import { proposeCompetition, proposeLifecycle, type ProductFacts } from '@/domain/promo/classify';
import { COMPETITION_LABEL, LIFECYCLE_LABEL, readMode, readTags, type Competition, type Lifecycle, type Mode, type TagGroup } from '@/domain/promo/tags';
import { brandKey, countedBrands } from '@/domain/promo/rules';
import { COST_SELECT, costLines } from '@/lib/costs';
import { loadPromoSettings } from './settings';

// Clasificar los productos de la cuenta: la regla propone el ciclo de vida y
// la competencia de cada uno, con el porqué. Lo que una persona puso a mano
// no se pisa. Recibe la base por parámetro para poder probarlo.

type Db = PrismaClient;

const DAY = 86_400_000;

export type Classified = {
  productId: string;
  name: string;
  // Quién arma su almanaque. En Manual las etiquetas no cambian nada hasta pasarlo a Automático.
  mode: Mode;
  facts: ProductFacts;
  // Por qué la regla no pudo proponerle un ciclo de vida. Vacío: se pudo.
  unclassified: string[];
  // Por qué no pudo decidir la competencia. Vacío: se pudo.
  competitionUnknown: string[];
  // Lo que le falta para que sus publicaciones puedan entrar a una oferta, aunque tenga etiquetas.
  offerBlockers: string[];
  // Lo que propone la regla para cada grupo, y si cambia lo que tiene.
  lifecycle: { now: Lifecycle | null; proposed: Lifecycle | null; why: string; manual: boolean; changes: boolean } | null;
  competition: { now: Competition | null; proposed: Competition | null; why: string; manual: boolean; changes: boolean } | null;
};

/** Las unidades de cada producto desde una fecha, sin las ventas canceladas. */
async function unitsSince(db: Db, accountId: string, from: Date): Promise<Map<string, number>> {
  const rows = await db.$queryRaw<{ productId: string; units: unknown }[]>`
    SELECT p."productId", SUM(COALESCE((l->>'quantity')::numeric, 0)) AS units
    FROM sales s
    JOIN stores st ON st.id = s."storeId"
    CROSS JOIN LATERAL jsonb_array_elements(s.lines) l
    JOIN publications p ON p."storeId" = s."storeId" AND (p.id = l->>'publicationId' OR p."externalId" = l->>'listingId')
    WHERE st."accountId" = ${accountId} AND s.state <> 'CANCELLED' AND s."orderedAt" >= ${from}::timestamp
    GROUP BY 1`;
  return new Map(rows.map((r) => [r.productId, Number(r.units ?? 0)]));
}

/**
 * Lo que la regla propone para cada producto con publicaciones en el canal.
 * apply: además lo guarda en los que no están puestos a mano. Devuelve los
 * productos a los que les cambió alguna etiqueta.
 */
/** El conteo de una clasificación: cuántos se vieron, cuántos se pudieron clasificar y cuántos no, por motivo. */
export function classifySummary(products: Classified[]) {
  const count = (list: string[]) => {
    const by = new Map<string, number>();
    for (const m of list) by.set(m, (by.get(m) ?? 0) + 1);
    return [...by].map(([motivo, productos]) => ({ motivo, productos }));
  };
  return {
    seen: products.length,
    manual: products.filter((p) => p.mode === 'MANUAL').length,
    auto: products.filter((p) => p.mode === 'AUTO').length,
    classifiable: products.filter((p) => p.unclassified.length === 0).length,
    unclassified: count(products.flatMap((p) => p.unclassified)),
    competitionUnknown: count(products.flatMap((p) => p.competitionUnknown)),
    // Los que no tienen costo en ninguna o en alguna medida: no pueden entrar a ofertas.
    withoutCost: products.filter((p) => p.offerBlockers.length > 0).length,
  };
}

export async function classifyAccount(
  db: Db,
  // includeManual: también los que están en Manual, para ponerles las etiquetas al pasarlos a Automático.
  args: { accountId: string; productIds?: string[]; apply: boolean; includeManual?: boolean; now?: Date },
): Promise<{ products: Classified[]; changed: string[] }> {
  const now = args.now ?? new Date();
  const settings = await loadPromoSettings(db, args.accountId);
  const rules = settings.rules.classify;
  const live: Prisma.PublicationWhereInput = { externalId: { not: null }, channelStatus: { notIn: ['CLOSED', 'DELETED'] }, channelCopy: { is: { missingSince: null } } };
  const products = await db.product.findMany({
    // Sin includeManual, solo los que están en Automático, que son los que usan las etiquetas para armar su almanaque.
    // No pide costo, ni etiquetas, ni pipeline: alcanza con una publicación viva en el canal.
    where: { accountId: args.accountId, publications: { some: live }, ...(args.productIds ? { id: { in: args.productIds } } : {}), ...(args.includeManual ? {} : { promotion: { is: { mode: 'AUTO' } } }) },
    orderBy: { name: 'asc' },
    select: {
      id: true,
      name: true,
      brand: true,
      stockSince: true,
      piecesPerUnit: true,
      promotion: true,
      ...COST_SELECT,
      stock: { select: { quantity: true } },
      publications: {
        where: live,
        orderBy: { createdAt: 'asc' },
        select: { id: true, createdAt: true, recreatedFromId: true, mainOptionId: true, installments: true, unitsPerSale: true, channelCopy: { select: { installments: true, price: true, discount: true } }, store: { select: { saleReader: { select: { historyDoneAt: true } } } } },
      },
    },
  });
  const ids = products.flatMap((p) => p.publications.map((x) => x.id));
  const [u90, u30, uClear, firstVisits, firstSales] = await Promise.all([
    unitsSince(db, args.accountId, new Date(now.getTime() - 90 * DAY)),
    unitsSince(db, args.accountId, new Date(now.getTime() - 30 * DAY)),
    unitsSince(db, args.accountId, new Date(now.getTime() - rules.clearanceDays * DAY)),
    db.publicationVisitDay.groupBy({ by: ['publicationId'], where: { publicationId: { in: ids }, visits: { gt: 0 } }, _min: { day: true } }),
    db.$queryRaw<{ productId: string; first: Date | null }[]>`
      SELECT p."productId", MIN(s."orderedAt") AS first
      FROM sales s
      JOIN stores st ON st.id = s."storeId"
      CROSS JOIN LATERAL jsonb_array_elements(s.lines) l
      JOIN publications p ON p."storeId" = s."storeId" AND (p.id = l->>'publicationId' OR p."externalId" = l->>'listingId')
      WHERE st."accountId" = ${args.accountId} AND s.state <> 'CANCELLED'
      GROUP BY 1`,
  ]);
  // La competencia de todos, en una sola consulta: la guardada en el producto y la guardada en sus publicaciones.
  const competitors = await db.competitorListing.findMany({
    where: { listPrice: { not: null }, OR: [{ productId: { in: products.map((p) => p.id) } }, { publicationId: { in: ids } }] },
    select: { productId: true, publicationId: true, listPrice: true, discountPct: true, brand: true, pieces: true },
  });
  const productOf = new Map(products.flatMap((p) => p.publications.map((x) => [x.id, p.id] as const)));
  // Las piezas que recibe el comprador en la forma sin cuotas de cada producto: la competencia se compara por pieza.
  const flatOf = (p: (typeof products)[number]) => p.publications.find((x) => (x.channelCopy?.installments ?? x.installments) === 0 && x.channelCopy?.price != null);
  const ourPieces = new Map(products.map((p) => [p.id, buyerPieces(p.piecesPerUnit, flatOf(p)?.unitsPerSale ?? p.publications[0]?.unitsPerSale ?? 1)] as const));
  const cheapest = new Map<string, number>();
  // Las marcas de la competencia que cuentan para la marca de cada producto, si su marca tiene lista.
  const counted = new Map(products.map((p) => [p.id, countedBrands(rules, p.brand)] as const));
  const others = new Set<string>();
  for (const c of competitors) {
    const owner = c.productId ?? (c.publicationId ? productOf.get(c.publicationId) : undefined);
    if (!owner) continue;
    // El precio del competidor, llevado a las piezas que vende la nuestra.
    const price = Math.round(priceForPieces(finalPriceOf(Number(c.listPrice), Number(c.discountPct ?? 0)), c.pieces, ourPieces.get(owner) ?? 1));
    if (!(price > 0)) continue;
    const list = counted.get(owner);
    if (list && !list.keys.has(brandKey(c.brand))) {
      others.add(owner);
      continue;
    }
    if (price < (cheapest.get(owner) ?? Infinity)) cheapest.set(owner, price);
  }
  const visitOf = new Map(firstVisits.map((v) => [v.publicationId, v._min.day]));
  const saleOf = new Map(firstSales.map((s) => [s.productId, s.first]));
  const out: Classified[] = [];
  const changed: string[] = [];
  const writes: (() => Promise<unknown>)[] = [];
  for (const p of products) {
    // La antigüedad: lo más viejo que se sabe de sus publicaciones, entre cuándo entró a la app, su primera visita y su primera venta.
    // Un producto recreado en otra categoría arranca de nuevo: cuenta solo desde que se recreó.
    const recreated = p.publications.some((x) => x.recreatedFromId !== null);
    const known: number[] = p.publications.map((x) => x.createdAt.getTime());
    if (!recreated) {
      for (const x of p.publications) {
        const v = visitOf.get(x.id);
        if (v) known.push(v.getTime());
      }
      const s = saleOf.get(p.id);
      if (s) known.push(s.getTime());
    }
    const complete = p.publications.every((x) => x.store.saleReader?.historyDoneAt != null);
    // El precio sin cuotas de hoy, para comparar con el competidor.
    const flat = flatOf(p);
    const facts: ProductFacts = {
      ageDays: known.length > 0 ? Math.floor((now.getTime() - Math.min(...known)) / DAY) : null,
      units90: complete ? (u90.get(p.id) ?? 0) : null,
      units30: complete ? (u30.get(p.id) ?? 0) : null,
      unitsClearance: complete ? (uClear.get(p.id) ?? 0) : null,
      stock: p.stockSince ? p.stock.reduce((n, s) => n + s.quantity, 0) : null,
      flatPrice: flat ? Math.round(finalPriceOf(Number(flat.channelCopy!.price), Number(flat.channelCopy!.discount ?? 0))) : null,
      competitorPrice: cheapest.get(p.id) ?? null,
      countedBrands: counted.get(p.id)?.names ?? null,
      otherBrands: others.has(p.id),
    };
    const tags = readTags(p.promotion);
    const manual = new Set((p.promotion?.manual ?? []) as TagGroup[]);
    const life = proposeLifecycle(facts, rules);
    const comp = proposeCompetition(facts, rules);
    // "Sin competencia" puesta a mano o por la regla: que el competidor esté lejos no la saca.
    const compKeeps = comp !== null && comp.value === null && tags.competition === 'NO_COMPETITION';
    // Sin costo no se sabe cuánto deja una oferta: sus publicaciones quedan afuera de todas.
    const costs = costLines(p).lines;
    const missing = costs.filter((l) => l.cost === null);
    const allMissing = missing.length > 0 && missing.length === costs.length;
    const row: Classified = {
      productId: p.id,
      name: p.name,
      mode: readMode(p.promotion?.mode),
      facts,
      unclassified: life ? [] : ['La tienda todavía no terminó de traer sus ventas viejas: sin eso no se sabe cuánto vendió.'],
      competitionUnknown: comp ? [] : [facts.competitorPrice === null ? 'No tiene competidores cargados con precio.' : 'No tiene una publicación sin cuotas con precio para comparar.'],
      offerBlockers: missing.length === 0 ? [] : [allMissing ? 'Sin costo cargado.' : `Sin costo cargado en ${missing.map((l) => l.label || 'una medida').join(', ')}.`],
      lifecycle: life ? { now: tags.lifecycle, proposed: life.value, why: life.why, manual: manual.has('lifecycle'), changes: !manual.has('lifecycle') && life.value !== tags.lifecycle } : null,
      competition: comp ? { now: tags.competition, proposed: compKeeps ? tags.competition : comp.value, why: comp.why, manual: manual.has('competition'), changes: !manual.has('competition') && !compKeeps && comp.value !== tags.competition } : null,
    };
    out.push(row);
    const changes = row.lifecycle?.changes || row.competition?.changes;
    if (changes) changed.push(p.id);
    if (!args.apply) continue;
    const prevWhy = p.promotion?.why && typeof p.promotion.why === 'object' && !Array.isArray(p.promotion.why) ? (p.promotion.why as Record<string, string>) : {};
    const why = { ...prevWhy, ...(row.lifecycle && !row.lifecycle.manual ? { lifecycle: row.lifecycle.why } : {}), ...(row.competition && !row.competition.manual ? { competition: row.competition.why } : {}) };
    const data = {
      ...(row.lifecycle?.changes ? { lifecycle: row.lifecycle.proposed } : {}),
      ...(row.competition?.changes ? { competition: row.competition.proposed } : {}),
      why,
    };
    if (changes || JSON.stringify(why) !== JSON.stringify(prevWhy)) writes.push(() => db.productPromotion.upsert({ where: { productId: p.id }, create: { productId: p.id, ...data }, update: data }));
  }
  // Se guarda de a varios a la vez: con cientos de productos, de a uno tarda demasiado.
  for (let i = 0; i < writes.length; i += 10) await Promise.all(writes.slice(i, i + 10).map((w) => w()));
  if (args.apply && !args.productIds) await db.promotionSettings.upsert({ where: { accountId: args.accountId }, create: { accountId: args.accountId, classifiedAt: now }, update: { classifiedAt: now } });
  return { products: out, changed };
}

/** Lo propuesto, en una frase por grupo, para mostrarlo. */
export function classifiedText(c: Classified): string[] {
  const out: string[] = [];
  if (c.lifecycle) out.push(`Ciclo de vida: ${c.lifecycle.proposed ? LIFECYCLE_LABEL[c.lifecycle.proposed] : 'sin etiqueta'}. ${c.lifecycle.why}${c.lifecycle.manual ? ' Está puesto a mano: no se cambia.' : ''}`);
  if (c.competition) out.push(`Competencia: ${c.competition.proposed ? COMPETITION_LABEL[c.competition.proposed] : 'sin etiqueta'}. ${c.competition.why}${c.competition.manual ? ' Está puesta a mano: no se cambia.' : ''}`);
  return out;
}
