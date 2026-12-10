import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { getChannelAdapter } from '@/channels';
import { findField, normalizeText } from '@/domain/catalog-data';
import { parseNameValueList } from '@/domain/name-value';
import { optionKey } from '@/domain/product-options';
import { checkPieces, isQuantityField, parsePiecesPerUnit, piecesAgainstInsur, type BocasRow, type PiecesCheck } from '@/domain/pieces';
import { setsOf, unitsOf } from '@/domain/stock';
import { loadSavedCategories } from '@/lib/catalog-categories';
import { PLAN_SELECT, productStockUnits } from '@/lib/stock-plan';

// Las piezas en tres niveles: las bocas del artículo de Insur, las piezas por
// unidad del producto y las unidades por venta de la publicación. Acá se
// cargan las piezas por unidad, se toman de Insur cuando el cruce es seguro, y
// se listan las diferencias. Nada cambia un dato del canal. Recibe la base por
// parámetro para poder probarlo.

type Db = PrismaClient | Prisma.TransactionClient;

export class PiecesError extends Error {}

// El cruce seguro: el automático confirmado con la ficha de Insur, o el que confirmó una persona.
const SURE = ['AUTO', 'CONFIRMED'] as const;

/** Guarda las piezas por unidad de un producto, a mano. Null las borra. */
export async function setPiecesPerUnit(db: Db, args: { accountId: string; productId: string; pieces: unknown }): Promise<number | null> {
  const pieces = parsePiecesPerUnit(args.pieces);
  if (pieces === 'invalid') throw new PiecesError('Las piezas por unidad tienen que ser un número entero de 1 en adelante, por ejemplo 4.');
  const r = await db.product.updateMany({ where: { id: args.productId, accountId: args.accountId }, data: { piecesPerUnit: pieces } });
  if (r.count === 0) throw new PiecesError('El producto no está en la cuenta.');
  return pieces;
}

async function bocasOf(db: Db, accountId: string, productIds?: string[]): Promise<Map<string, BocasRow[]>> {
  const links = await db.insurArticleLink.findMany({
    where: { accountId, status: { in: [...SURE] }, productId: productIds ? { in: productIds } : { not: null } },
    orderBy: { code: 'asc' },
    select: { productId: true, code: true, bocas: true, data: { select: { bocas: true } } },
  });
  const out = new Map<string, BocasRow[]>();
  for (const l of links) out.set(l.productId!, [...(out.get(l.productId!) ?? []), { code: l.code, bocas: l.bocas ?? l.data?.bocas ?? null }]);
  return out;
}

/**
 * Toma las piezas por unidad de las bocas de Insur en los productos que no
 * las tienen cargadas, cuando el cruce es seguro y todos sus artículos dicen
 * lo mismo. Nunca pisa un valor cargado. Devuelve cuántos productos completó.
 */
export async function fillPiecesFromInsur(db: Db, accountId: string, productIds: string[]): Promise<number> {
  if (productIds.length === 0) return 0;
  const empty = await db.product.findMany({ where: { accountId, id: { in: productIds }, piecesPerUnit: null, kind: 'INDIVIDUAL' }, select: { id: true } });
  if (empty.length === 0) return 0;
  const bocas = await bocasOf(db, accountId, empty.map((p) => p.id));
  let filled = 0;
  for (const p of empty) {
    const r = piecesAgainstInsur(null, bocas.get(p.id) ?? []);
    if (r.state !== 'fill') continue;
    // Si mientras tanto alguien lo cargó a mano, queda lo suyo.
    filled += (await db.product.updateMany({ where: { id: p.id, piecesPerUnit: null }, data: { piecesPerUnit: r.pieces } })).count;
  }
  return filled;
}

/** Los avisos de un producto: sus piezas por unidad contra las bocas de sus artículos de Insur. */
export async function insurPieceWarnings(db: Db, accountId: string, productId: string): Promise<string[]> {
  const p = await db.product.findFirst({ where: { id: productId, accountId }, select: { piecesPerUnit: true } });
  if (!p) return [];
  const r = piecesAgainstInsur(p.piecesPerUnit, (await bocasOf(db, accountId, [productId])).get(productId) ?? []);
  // Sin cargar y con las bocas claras no es un aviso: se completan solas en la próxima lectura del sistema de Insur.
  return r.state === 'warn' ? r.warnings : [];
}

export type InsurPieceIssue = { productId: string; product: string; brand: string | null; piecesPerUnit: number | null; bocas: BocasRow[]; warnings: string[] };

/** Los productos de la cuenta cuyas piezas por unidad no coinciden con las bocas de Insur, o que no se pueden leer. */
export async function insurPieceIssues(db: Db, accountId: string): Promise<InsurPieceIssue[]> {
  const bocas = await bocasOf(db, accountId);
  if (bocas.size === 0) return [];
  const products = await db.product.findMany({ where: { accountId, id: { in: [...bocas.keys()] } }, orderBy: { name: 'asc' }, select: { id: true, name: true, brand: true, piecesPerUnit: true } });
  return products.flatMap((p) => {
    const rows = bocas.get(p.id) ?? [];
    const r = piecesAgainstInsur(p.piecesPerUnit, rows);
    // Sin cargar y con las bocas claras no es una diferencia: se completan solas en la próxima lectura.
    if (r.state !== 'warn') return [];
    return [{ productId: p.id, product: p.name, brand: p.brand, piecesPerUnit: p.piecesPerUnit, bocas: rows, warnings: r.warnings }];
  });
}

// ───────────────────────────── La publicación ─────────────────────────────

const PUB_SELECT = {
  ...PLAN_SELECT,
  attributes: true,
  mainOptionId: true,
  productId: true,
  product: { select: { ...PLAN_SELECT.product.select, name: true, brand: true, kitContents: true, piecesPerUnit: true } },
  channelCopy: { select: { ...PLAN_SELECT.channelCopy.select, attributes: true, attributeIds: true, categoryId: true } },
} satisfies Prisma.PublicationSelect;

type PubRow = Prisma.PublicationGetPayload<{ select: typeof PUB_SELECT }>;

function attributeIds(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const v = value as { id?: unknown } | null;
    if (v && typeof v.id === 'string') out[key] = v.id;
  }
  return out;
}

/** Los datos de catálogo de cantidad de una publicación: los de la app o, si no tiene ninguno, los leídos del canal. */
function quantityFields(r: PubRow): { field: string; name: string; value: string }[] {
  const adapter = getChannelAdapter(r.store.channel.kind, r.store.channel.name);
  const formFields = r.channelCopy?.categoryId ? (adapter.catalog?.category(r.channelCopy.categoryId)?.fields ?? []) : [];
  const ids = attributeIds(r.channelCopy?.attributeIds);
  const idOf = (name: string) => ids[normalizeText(name)] ?? findField(formFields, name)?.id ?? null;
  const pick = (raw: unknown) =>
    parseNameValueList(raw).flatMap((a) => {
      const id = idOf(a.name);
      return id && isQuantityField(id) ? [{ field: id, name: a.name, value: a.value }] : [];
    });
  const app = pick(r.attributes);
  return app.length > 0 ? app : pick(r.channelCopy?.attributes);
}

function checkOf(r: PubRow): PiecesCheck {
  return checkPieces({ piecesPerUnit: r.product.piecesPerUnit, unitsPerSale: unitsOf(r.unitsPerSale), catalog: quantityFields(r), kitContents: r.product.kitContents, title: r.title });
}

export type QuantityPreview = { stockUnits: number; now: number; withSuggested: number };

/** Con el stock del producto en su unidad: lo que alcanza para vender hoy y lo que alcanzaría con las unidades por venta sugeridas. */
function previewOf(r: PubRow, check: PiecesCheck): QuantityPreview | null {
  if (check.suggestedUnitsPerSale === null) return null;
  const stock = productStockUnits(r);
  if (stock === null) return null;
  return { stockUnits: stock, now: Math.max(setsOf(stock, check.unitsPerSale), 0), withSuggested: Math.max(setsOf(stock, check.suggestedUnitsPerSale), 0) };
}

/** Las piezas de una publicación: lo que recibe el comprador, lo que dicen el catálogo, el kit y el título, y los avisos. */
export async function publicationPieces(db: Db, accountId: string, publicationId: string) {
  const r = await db.publication.findFirst({ where: { id: publicationId, product: { accountId } }, select: PUB_SELECT });
  if (!r) return null;
  await loadSavedCategories(db as PrismaClient, r.store.channel.kind);
  const check = checkOf(r);
  const insur = await insurPieceWarnings(db, accountId, r.productId);
  return { check, preview: previewOf(r, check), insurWarnings: insur };
}

export type PieceDifference = {
  productId: string;
  product: string;
  brand: string | null;
  piecesPerUnit: number | null;
  // Nivel 1 contra 2: las bocas de Insur y lo que no coincide.
  bocas: BocasRow[];
  insurWarnings: string[];
  // Nivel 2 contra 3: cada publicación cuya cantidad no coincide.
  publications: { id: string; externalId: string | null; title: string | null; main: boolean; check: PiecesCheck; preview: QuantityPreview | null }[];
};

/**
 * Los productos con diferencias en cualquiera de los tres niveles: las piezas
 * por unidad contra las bocas de Insur, y lo que recibe el comprador contra el
 * dato de catálogo de cantidad, el contenido del kit y el título. Con la vista
 * previa de la cantidad en el canal. Solo lee.
 */
export async function pieceDifferences(db: PrismaClient, accountId: string, filters: { brand?: string[] } = {}): Promise<PieceDifference[]> {
  const rows = await db.publication.findMany({
    where: { product: { accountId, kind: 'INDIVIDUAL' }, channelStatus: { notIn: ['CLOSED', 'DELETED'] } },
    orderBy: [{ product: { name: 'asc' } }, { createdAt: 'asc' }],
    select: PUB_SELECT,
  });
  for (const kind of new Set(rows.map((r) => r.store.channel.kind))) await loadSavedCategories(db, kind);
  const issues = new Map((await insurPieceIssues(db, accountId)).map((i) => [i.productId, i]));
  const bocas = await bocasOf(db, accountId);
  const out = new Map<string, PieceDifference>();
  const rowOf = (p: { id: string; name: string; brand: string | null; piecesPerUnit: number | null }) => {
    const found = out.get(p.id) ?? { productId: p.id, product: p.name, brand: p.brand, piecesPerUnit: p.piecesPerUnit, bocas: bocas.get(p.id) ?? [], insurWarnings: issues.get(p.id)?.warnings ?? [], publications: [] };
    out.set(p.id, found);
    return found;
  };
  for (const r of rows) {
    const check = checkOf(r);
    if (check.differs.length === 0) continue;
    rowOf({ id: r.productId, name: r.product.name, brand: r.product.brand, piecesPerUnit: r.product.piecesPerUnit }).publications.push({
      id: r.id,
      externalId: r.externalId,
      title: r.title,
      main: r.mainOptionId === null,
      check,
      preview: previewOf(r, check),
    });
  }
  // Los que solo tienen la diferencia con Insur, aunque sus publicaciones estén bien o no tengan ninguna.
  for (const i of issues.values()) rowOf({ id: i.productId, name: i.product, brand: i.brand, piecesPerUnit: i.piecesPerUnit });
  const brands = new Set((filters.brand ?? []).map(optionKey));
  return [...out.values()].filter((d) => brands.size === 0 || (d.brand !== null && brands.has(optionKey(d.brand)))).sort((a, b) => a.product.localeCompare(b.product, 'es'));
}
