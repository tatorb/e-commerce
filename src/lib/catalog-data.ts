import { ensureChannelCategory, ensureFullCategory, loadSavedCategories } from '@/lib/catalog-categories';
import { fingerprint, parseFingerprints } from '@/domain/channel-sync';
import { noteRemovedAttributes, parseRemovedAttributes } from '@/domain/removed-attributes';
import type { NameValue } from '@/domain/name-value';
import { categoryAlerts, type CategoryAlert } from '@/lib/channel-category';
import { Prisma, type PrismaClient } from '@/generated/prisma/client';
import { getChannelAdapter } from '@/channels';
import {
  CatalogError,
  cleanCatalogValues,
  editableFields,
  findCategory,
  mergeCatalogAttributes,
  normalizeText,
  proposeFromSpecs,
  readCatalogValues,
  resolveCatalog,
  type CatalogField,
  channelFichaOf,
  fichaChanges,
  type FichaChange,
  type FichaValues,
} from '@/domain/catalog-data';
import { parseNameValueList } from '@/domain/name-value';
import { familyMemberIds, lockFamily } from '@/domain/family-members';
import { measuresOf } from '@/lib/media';
import { categoryLabel, clashText, productChannelCategories, type ChannelCategoryGroup } from '@/lib/channel-category';

// Los datos de catálogo de una publicación: busca el canal de su tienda y la
// categoría que le toca, y lee o guarda los valores. Recibe la base por
// parámetro para poder probarlo.

type Db = PrismaClient | Prisma.TransactionClient;
type CategoryRef = { id: string; name: string };

async function load(db: Db, publicationId: string) {
  const pub = await db.publication.findUnique({
    where: { id: publicationId },
    select: {
      id: true,
      storeId: true,
      attributes: true,
      removedAttributes: true,
      channelCategory: true,
      productId: true,
      channelCopy: { select: { categoryId: true, details: true, missingSince: true, attributes: true, readAt: true } },
      store: { select: { channel: { select: { kind: true, name: true } } } },
      product: { select: { productType: true, brand: true, partNumber: true, origin: true, specs: true } },
    },
  });
  if (!pub) throw new CatalogError('La publicación no existe.');
  const channel = pub.store.channel;
  const adapter = getChannelAdapter(channel.kind, channel.name);
  // Las categorías que se trajeron del canal: cualquiera, no solo las de la lista fija.
  await loadSavedCategories(db, channel.kind);
  // Los campos de su categoría con todo lo que acepta el canal: la primera vez se leen de allá.
  if (adapter.catalog && '$transaction' in db) {
    const now = resolveCatalog(adapter.catalog, pub.product.productType?.trim() || null, pub.channelCategory).category;
    if (now) await ensureFullCategory(db as PrismaClient, { storeId: pub.storeId, kind: channel.kind, categoryId: now.id });
  }
  return { pub, adapter, channelName: channel.name, catalog: adapter.catalog };
}

const ref = (c: CategoryRef | null): CategoryRef | null => (c ? { id: c.id, name: c.name } : null);

export type CatalogData = {
  // Lo de la ficha (marca, número de pieza, origen) que el canal tiene distinto, y lo que tiene el canal.
  fichaDiffs: FichaChange[];
  fichaInChannel: FichaValues | null;
  // Los valores de los mismos campos como se leyeron del canal la última vez, y cuándo. Null: todavía no se leyó.
  channelValues: Record<string, string> | null;
  channelReadAt: Date | null;
  // En una familia, los campos que cambian con la medida, como el diámetro: el valor de cada medida.
  byMeasure: { id: string; externalId: string | null; label: string; values: Record<string, string> }[];
  channelName: string;
  family: string | null;
  categories: CategoryRef[];
  category: CategoryRef | null;
  /** De dónde salió la categoría: la familia del producto o la elección a mano. */
  source: 'family' | 'manual' | null;
  familyCategory: CategoryRef | null;
  /** Los campos que se cargan, en el orden del formulario del canal. */
  fields: CatalogField[];
  /** Los que salen de la ficha, con su valor. */
  fromProduct: { field: CatalogField; value: string | null }[];
  /** Lo cargado, por código de campo. */
  values: Record<string, string>;
  /**
   * Los que suelen ser iguales en toda la tienda y la publicación no tiene: el
   * valor de la mayoría de las publicaciones de la tienda, y de cuántas.
   */
  fromStore: Record<string, { value: string; count: number; total: number }>;
  /** Lo que propone la ficha técnica del producto para los campos vacíos, y de qué dato sale. No está guardado. */
  fromSpecs: Record<string, { value: string; spec: string }>;
  /** La categoría que tiene la publicación en el canal, como se leyó. Null si todavía no se leyó. */
  inChannel: CategoryRef | null;
  /** En qué categorías tiene el canal las publicaciones activas del producto en la tienda. */
  productInChannel: ChannelCategoryGroup[];
  /** El aviso si la categoría de la app no es la del canal, o el producto está en varias. Null si coinciden. */
  categoryWarning: string | null;
  // El canal le cambió la categoría por su cuenta hace poco, o el producto quedó en dos categorías.
  categoryAlert: CategoryAlert | null;
};

/**
 * El valor más usado en las publicaciones de la tienda, como las leyó el canal,
 * para cada campo que suele ser igual en toda la tienda.
 */
async function storeValues(db: Db, storeId: string, fields: CatalogField[]): Promise<CatalogData['fromStore']> {
  if (fields.length === 0) return {};
  const rows = await db.$queryRaw<{ name: string; value: string; n: bigint }[]>`
    SELECT a->>'name' AS name, a->>'value' AS value, count(*) AS n
    FROM channel_copies c
    JOIN publications p ON p.id = c."publicationId",
    jsonb_array_elements(CASE WHEN jsonb_typeof(c.attributes) = 'array' THEN c.attributes ELSE '[]'::jsonb END) a
    WHERE p."storeId" = ${storeId} AND coalesce(a->>'value', '') <> ''
    GROUP BY 1, 2`;
  const out: CatalogData['fromStore'] = {};
  for (const f of fields) {
    const mine = rows.filter((r) => normalizeText(r.name) === normalizeText(f.label) && (!f.options || f.options.includes(r.value)));
    if (mine.length === 0) continue;
    const top = mine.reduce((a, b) => (b.n > a.n ? b : a));
    out[f.id] = { value: top.value, count: Number(top.n), total: mine.reduce((sum, r) => sum + Number(r.n), 0) };
  }
  return out;
}

/** Lo que muestra la tarjeta de datos de catálogo. Null si el canal no tiene categorías. */
export async function loadCatalogData(db: Db, publicationId: string): Promise<CatalogData | null> {
  const { pub, adapter, channelName, catalog } = await load(db, publicationId);
  if (!catalog) return null;
  const copy = pub.channelCopy && !pub.channelCopy.missingSince ? pub.channelCopy : null;
  const inChannel = copy?.categoryId ? { id: copy.categoryId, name: categoryLabel(adapter, copy.categoryId, copy.details) } : null;
  const productInChannel = await productChannelCategories(db, { productId: pub.productId, storeId: pub.storeId });
  const family = pub.product.productType?.trim() || null;
  const { category, source, familyCategory } = resolveCatalog(catalog, family, pub.channelCategory);
  const fields = category ? editableFields(category) : [];
  const values = readCatalogValues(fields, parseNameValueList(pub.attributes));
  // Lo último que se leyó del canal de esos mismos campos: lo que se guarda en la app no lo cambia.
  const channelValues = copy ? readCatalogValues(fields, parseNameValueList(copy.attributes)) : null;
  const fromStore = await storeValues(db, pub.storeId, fields.filter((f) => f.sameInStore && !values[f.id]));
  return {
    byMeasure: await measureValues(db, pub.id, fields),
    channelName,
    family,
    categories: catalog.categories,
    category: ref(category),
    source,
    familyCategory: ref(familyCategory),
    fields,
    fromProduct: (category?.fields ?? [])
      .filter((f) => f.fromProduct)
      .map((field) => ({ field, value: pub.product[field.fromProduct!]?.trim() || null })),
    values,
    channelValues,
    // Marca, número de pieza y origen: lo que el canal tiene distinto de la ficha.
    fichaDiffs: fichaChanges(pub.product, copy ? channelFichaOf(copy.details) : null, catalog.productFieldIds),
    fichaInChannel: copy ? channelFichaOf(copy.details) : null,
    channelReadAt: copy?.readAt ?? null,
    fromStore,
    fromSpecs: proposeFromSpecs(fields, values, parseNameValueList(pub.product.specs)),
    inChannel,
    productInChannel,
    categoryWarning: warningOf(channelName, ref(category), inChannel, productInChannel),
    categoryAlert: (await categoryAlerts(db, [pub.id])).get(pub.id) ?? null,
  };
}

/** En una familia, lo que cada medida tiene distinto en los datos de catálogo. Vacío si no cambia nada. */
async function measureValues(db: Db, publicationId: string, fields: CatalogField[]): Promise<CatalogData['byMeasure']> {
  const ids = await familyMemberIds(db, publicationId);
  if (ids.length < 2 || fields.length === 0) return [];
  const rows = await db.publication.findMany({
    where: { id: { in: ids }, mainOptionId: null },
    orderBy: { createdAt: 'asc' },
    select: { id: true, externalId: true, variantKey: true, attributes: true, product: { select: { variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } } },
  });
  if (rows.length < 2) return [];
  const measures = measuresOf(rows[0].product.variants);
  const all = rows.map((r) => ({ r, values: readCatalogValues(fields, parseNameValueList(r.attributes)) }));
  const differ = fields.filter((f) => new Set(all.map((x) => x.values[f.id] ?? '')).size > 1).map((f) => f.id);
  if (differ.length === 0) return [];
  return all.map(({ r, values }) => ({
    id: r.id,
    externalId: r.externalId,
    label: measures.find((m) => m.key === r.variantKey)?.label ?? 'Sin medida',
    values: Object.fromEntries(differ.map((id) => [id, values[id] ?? ''])),
  }));
}

/** Si la app y el canal no coinciden en la categoría. */
function warningOf(channelName: string, app: CategoryRef | null, inChannel: CategoryRef | null, groups: ChannelCategoryGroup[]): string | null {
  if (groups.length > 1) return clashText(groups, channelName);
  const theirs = inChannel ?? (groups[0] ? { id: groups[0].categoryId, name: groups[0].name } : null);
  if (!theirs || !app || theirs.id === app.id) return null;
  return `En la app la categoría es ${app.name} (${app.id}) y en ${channelName} es ${theirs.name} (${theirs.id}). Cada producto va en la categoría que eligió ${channelName}: cambiala en Datos de catálogo antes de crear otra opción o medida.`;
}

/**
 * Guarda datos de catálogo. Con category, primero cambia la categoría (null
 * vuelve a la de la familia). Con expectedCategoryId, no guarda si la
 * categoría cambió mientras tanto. Los campos que no llegan quedan como
 * estaban; un campo vacío se borra.
 */
export async function saveCatalogData(
  db: PrismaClient,
  args: {
    publicationId: string;
    category?: string | null;
    expectedCategoryId?: string;
    values: Record<string, string | string[] | null | undefined>;
    // Solo esta medida de la familia: para los campos que cambian con la medida, como el diámetro.
    onlyThis?: boolean;
    // Desde el formulario, que manda todos los campos: a las demás medidas van solo los que cambiaron acá, así no se pisa lo que cada medida tiene distinto.
    onlyChanged?: boolean;
  },
) {
  // Cualquier categoría del canal: si es un código que la app todavía no tiene, se lee del canal y se guarda.
  if (typeof args.category === 'string' && args.category.trim()) {
    const first = await load(db, args.publicationId);
    if (first.catalog && !findCategory(first.catalog, args.category) && first.catalog.fetchCategory) {
      const looksLikeCode = /^[A-Z]{3}\d{3,}$/i.test(args.category.trim());
      if (looksLikeCode) await ensureChannelCategory(db, { storeId: first.pub.storeId, kind: first.pub.store.channel.kind, categoryId: args.category });
    }
  }
  // Con los campos de la categoría al día: la primera vez se leen del canal.
  await load(db, args.publicationId);
  return db.$transaction(async (tx) => {
    // De a un cambio por publicación a la vez, así no se pisan los atributos.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`attributes:${args.publicationId}`}))`;
    // Las demás medidas de la familia llevan los mismos datos de catálogo.
    const members = await lockFamily(tx, args.publicationId);
    const { pub, channelName, catalog } = await load(tx, args.publicationId);
    if (!catalog) throw new CatalogError(`${channelName} todavía no tiene datos de catálogo en la app.`);
    const family = pub.product.productType?.trim() || null;

    let chosen = pub.channelCategory;
    if (args.category !== undefined) {
      const wanted = args.category === null ? null : findCategory(catalog, args.category);
      if (args.category !== null && !wanted) {
        const names = catalog.categories.map((c) => `${c.name} (${c.id})`).join(', ');
        throw new CatalogError(`No hay una categoría «${args.category}». Pasá el código de cualquier categoría de ${channelName}, por ejemplo MLA458790, o una de estas: ${names}.`);
      }
      // Si es la misma que la de la familia, no queda fijada: sigue a la familia.
      chosen = wanted && wanted.id !== catalog.categoryForFamily(family) ? wanted.id : null;
      // La categoría es de toda la familia de medidas.
      if (chosen !== pub.channelCategory) await tx.publication.updateMany({ where: { id: { in: members } }, data: { channelCategory: chosen } });
    }

    const { category, source } = resolveCatalog(catalog, family, chosen);
    if (args.expectedCategoryId && category?.id !== args.expectedCategoryId) {
      throw new CatalogError('La categoría de la publicación cambió. Recargá la página.');
    }
    const attributes = parseNameValueList(pub.attributes);
    if (Object.keys(args.values).length > 0) {
      if (!category) throw new CatalogError('La publicación no tiene categoría: elegí una primero.');
      const values = cleanCatalogValues(category.fields, args.values);
      const merged = mergeCatalogAttributes(attributes, category.fields, values);
      // Lo que se borra a propósito queda anotado: si el canal lo vuelve a poner, la app no lo copia. Lo que se
      // vuelve a cargar sale de esa lista.
      const label = (id: string) => category.fields.find((f) => f.id === id)?.label ?? id;
      const marks = (ids: Record<string, string | null>) => ({ removed: Object.entries(ids).filter(([, v]) => v === null).map(([id]) => label(id)), set: Object.entries(ids).filter(([, v]) => v !== null).map(([id]) => label(id)) });
      const now = new Date();
      await tx.publication.update({ where: { id: pub.id }, data: { attributes: merged, removedAttributes: noteRemovedAttributes(parseRemovedAttributes(pub.removedAttributes), marks(values), now) } });
      // En cada medida cambian los mismos campos; lo demás de cada una queda como estaba.
      const before = readCatalogValues(editableFields(category), attributes);
      const shared = args.onlyChanged ? Object.fromEntries(Object.entries(values).filter(([id, v]) => (before[id] ?? null) !== (v ?? null))) : values;
      const others = args.onlyThis || Object.keys(shared).length === 0 ? [] : await tx.publication.findMany({ where: { id: { in: members.filter((id) => id !== pub.id) } }, select: { id: true, attributes: true, removedAttributes: true } });
      const saved: { id: string; attributes: NameValue[] }[] = [{ id: pub.id, attributes: merged }];
      for (const other of others) {
        const next = mergeCatalogAttributes(parseNameValueList(other.attributes), category.fields, shared);
        await tx.publication.update({ where: { id: other.id }, data: { attributes: next, removedAttributes: noteRemovedAttributes(parseRemovedAttributes(other.removedAttributes), marks(shared), now) } });
        saved.push({ id: other.id, attributes: next });
      }
      // Guardar los datos de catálogo es decidir que vale lo de la app: si quedó distinto de lo leído del canal,
      // queda por subir, aunque el valor guardado sea el mismo que ya tenía la app o el canal también haya cambiado.
      const copies = await tx.channelCopy.findMany({ where: { publicationId: { in: saved.map((x) => x.id) } }, select: { publicationId: true, attributes: true, fingerprints: true, agreed: true } });
      for (const copy of copies) {
        const mine = saved.find((x) => x.id === copy.publicationId)!;
        const theirs = fingerprint('attributes', parseNameValueList(copy.attributes));
        const agreed = parseFingerprints(copy.agreed);
        const prints = parseFingerprints(copy.fingerprints);
        if (fingerprint('attributes', mine.attributes) === theirs || (agreed.attributes === theirs && prints.attributes === theirs)) continue;
        await tx.channelCopy.update({ where: { publicationId: copy.publicationId }, data: { fingerprints: { ...prints, attributes: theirs }, agreed: { ...agreed, attributes: theirs } } });
      }
      return { category: ref(category), source, values: readCatalogValues(editableFields(category), merged) };
    }
    return { category: ref(category), source, values: category ? readCatalogValues(editableFields(category), attributes) : {} };
  });
}

// ───────────── Por medida, antes de que exista la publicación de cada medida ─────────────

type PendingByMeasure = Record<string, { label: string; values: Record<string, string | null> }>;

const readPending = (raw: unknown): PendingByMeasure => (raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as PendingByMeasure) : {});
const sameMeasureText = (a: string, b: string) => {
  const n = (x: string) => x.replace(/\s+/g, '').replace(/,/g, '.').replace(/mm$/i, '').toLowerCase();
  return n(a) === n(b);
};

/**
 * Guarda en el producto los datos de catálogo de cada medida de la ficha, para cuando la medida todavía no tiene su
 * publicación: un producto sin publicar con una sola publicación y varias medidas. Se revisan con el formulario de la
 * categoría de la publicación, igual que al guardar. Pasan solos a cada publicación cuando se crea la medida.
 */
export async function savePendingByMeasure(
  db: PrismaClient,
  args: { publicationId: string; entries: { measure: string; values: Record<string, string | string[] | null | undefined> }[] },
): Promise<{ measure: string; values: Record<string, string | null> }[]> {
  const { pub, channelName, catalog } = await load(db, args.publicationId);
  if (!catalog) throw new CatalogError(`${channelName} todavía no tiene datos de catálogo en la app.`);
  const { category } = resolveCatalog(catalog, pub.product.productType?.trim() || null, pub.channelCategory);
  if (!category) throw new CatalogError('La publicación no tiene categoría: elegí una primero.');
  const product = await db.product.findUniqueOrThrow({ where: { id: pub.productId }, select: { catalogByMeasure: true, variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } });
  const measures = measuresOf(product.variants);
  const pending = readPending(product.catalogByMeasure);
  const out: { measure: string; values: Record<string, string | null> }[] = [];
  for (const e of args.entries) {
    const measure = measures.find((m) => sameMeasureText(m.label, e.measure));
    if (!measure) throw new CatalogError(`La ficha no tiene la medida «${e.measure}». Tiene ${measures.map((m) => m.label).join(', ') || 'ninguna'}. No se guardó nada.`);
    const values = cleanCatalogValues(category.fields, e.values);
    pending[measure.key] = { label: measure.label, values: { ...(pending[measure.key]?.values ?? {}), ...values } };
    out.push({ measure: measure.label, values });
  }
  await db.product.update({ where: { id: pub.productId }, data: { catalogByMeasure: pending } });
  return out;
}

/** Lo que quedó guardado por medida y todavía no pasó a ninguna publicación, con el nombre de cada campo. */
export async function loadPendingByMeasure(db: Db, publicationId: string): Promise<{ measure: string; values: Record<string, string | null> }[]> {
  const { pub, catalog } = await load(db, publicationId);
  const product = await db.product.findUniqueOrThrow({ where: { id: pub.productId }, select: { catalogByMeasure: true } });
  const pending = readPending(product.catalogByMeasure);
  if (Object.keys(pending).length === 0) return [];
  const fields = catalog ? (resolveCatalog(catalog, pub.product.productType?.trim() || null, pub.channelCategory).category?.fields ?? []) : [];
  const label = (id: string) => fields.find((f) => f.id === id)?.label ?? id;
  return Object.values(pending).map((p) => ({ measure: p.label, values: Object.fromEntries(Object.entries(p.values).map(([id, v]) => [label(id), v])) }));
}

/**
 * Cuando ya existen las publicaciones de las medidas: les pasa lo que estaba guardado por medida en el producto, a la
 * de cada medida y a sus opciones de venta, y lo saca de pendientes. Devuelve en cuáles quedó.
 */
export async function applyPendingCatalog(db: PrismaClient, productId: string): Promise<{ measure: string; publications: string[] }[]> {
  const product = await db.product.findUnique({ where: { id: productId }, select: { catalogByMeasure: true } });
  const pending = readPending(product?.catalogByMeasure);
  const keys = Object.keys(pending);
  if (keys.length === 0) return [];
  const pubs = await db.publication.findMany({ where: { productId, variantKey: { in: keys }, archivedAt: null, channelStatus: { notIn: ['CLOSED', 'DELETED'] } }, orderBy: { createdAt: 'asc' }, select: { id: true, externalId: true, variantKey: true } });
  const done: { measure: string; publications: string[] }[] = [];
  for (const key of keys) {
    const mine = pubs.filter((p) => p.variantKey === key);
    if (mine.length === 0) continue;
    const applied: string[] = [];
    for (const p of mine) {
      try {
        await saveCatalogData(db, { publicationId: p.id, values: pending[key].values, onlyThis: true });
        applied.push(p.externalId ?? p.id);
      } catch (e) {
        // Si la categoría cambió y un campo ya no va, queda pendiente para que se vea.
        if (!(e instanceof CatalogError)) throw e;
      }
    }
    if (applied.length === 0) continue;
    done.push({ measure: pending[key].label, publications: applied });
    delete pending[key];
  }
  if (done.length > 0) await db.product.update({ where: { id: productId }, data: { catalogByMeasure: Object.keys(pending).length > 0 ? pending : Prisma.DbNull } });
  return done;
}
