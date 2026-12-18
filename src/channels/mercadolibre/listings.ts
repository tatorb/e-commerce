import type { ChannelStatus } from '@/generated/prisma/enums';
import { INTERNAL_ATTRIBUTE_IDS } from '@/domain/attribute-values';
import { BULK_MAX, MercadoLibreRequestError, mlGet, readItems } from './http';
import { mercadolibreCatalog } from './catalog';
import type { ChannelFamily, ChannelListing, ChannelListings, ChannelPackage, ListingStatus } from '../listings-types';
import { LOW_INTEREST_PLAN } from '@/domain/pricing';
import { warrantyOf } from './warranty';

// Leer las publicaciones propias de la cuenta conectada. Solo lo público de
// cada publicación: no se leen órdenes, compradores ni mensajes.

const PAGE = 100;
// Más allá de este punto Mercado Libre no pagina por posición: hay que recorrer.
const OFFSET_MAX = 1000;
const SCAN_PAGES_MAX = 500;
// Pocos pedidos a la vez: Mercado Libre corta con "demasiados pedidos".
const PARALLEL = 3;
const VISIT_DAYS = 90;

const ITEM_FIELDS = [
  'id',
  'seller_id',
  'title',
  'price',
  'original_price',
  'listing_type_id',
  'tags',
  'status',
  'sub_status',
  'permalink',
  'sold_quantity',
  'available_quantity',
  'shipping',
  'category_id',
  'pictures',
  'video_id',
  'attributes',
  'variations',
  'seller_custom_field',
  'user_product_id',
  'family_name',
  'sale_terms',
  'health',
  'last_updated',
];

// Los que van a la ficha y no a los datos de catálogo.
const BRAND = 'BRAND';
const PART_NUMBER = 'PART_NUMBER';
const ORIGIN = 'ORIGIN';
const SELLER_SKU = 'SELLER_SKU';
const PACKAGE_IDS = ['PACKAGE_HEIGHT', 'PACKAGE_WIDTH', 'PACKAGE_LENGTH', 'PACKAGE_WEIGHT'];
// Los datos internos de Mercado Libre: no son del formulario de ninguna categoría y no se traen.
const INTERNAL_IDS = new Set<string>(INTERNAL_ATTRIBUTE_IDS);

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** El valor de un atributo: value_name o, si tiene varios, sus nombres. */
function attributeValue(a: Obj): string | null {
  const name = str(a.value_name);
  if (name) return name;
  const names = arr(a.values)
    .map((v) => (isObj(v) ? str(v.name) : null))
    .filter((v): v is string => v !== null);
  return names.length > 0 ? names.join(', ') : null;
}

/** Si Mercado Libre la finalizó por sus políticas: sigue "en revisión" para siempre, con el motivo "forbidden", y en su panel dice "Finalizada por Mercado Libre". */
export function closedByChannelOf(raw: unknown, sub: unknown): boolean {
  const codes = arr(sub);
  return raw === 'under_review' && codes.includes('forbidden') && !codes.includes('deleted') && !codes.some((c) => typeof c === 'string' && NEEDS_FIX.includes(c));
}

/**
 * El estado como lo maneja la app. Una eliminada sigue apareciendo con su
 * estado de antes (finalizada, inactiva o en revisión) y el motivo "deleted":
 * es eliminada en cualquiera de ellos. La que Mercado Libre finalizó por sus
 * políticas es una finalizada, no una en revisión.
 */
export function statusOf(raw: unknown, sub: unknown): ChannelStatus {
  if (arr(sub).includes('deleted')) return 'DELETED';
  if (raw === 'active') return 'ACTIVE';
  if (raw === 'paused') return 'PAUSED';
  if (raw === 'closed') return 'CLOSED';
  if (raw === 'under_review') return closedByChannelOf(raw, sub) ? 'CLOSED' : 'UNDER_REVIEW';
  return 'INACTIVE';
}

// Los motivos de estado que informa Mercado Libre (sub_status), en palabras.
// Un motivo que no está acá se muestra con su código, para no perderlo.
const SUB_STATUS_TEXT: Record<string, string> = {
  deleted: 'Eliminada.',
  forbidden: 'Mercado Libre la prohibió por no cumplir sus políticas.',
  freezed: 'Mercado Libre la congeló.',
  held: 'Mercado Libre la retuvo.',
  suspended: 'Mercado Libre la suspendió.',
  banned: 'Mercado Libre la bloqueó.',
  expired: 'Venció.',
  out_of_stock: 'Sin stock.',
  waiting_for_patch: 'Mercado Libre pide corregir datos para volver a activarla.',
  pending_documentation: 'Mercado Libre pide documentación.',
  picture_download_pending: 'Mercado Libre todavía está bajando las fotos.',
  warning: 'Mercado Libre la marcó con una advertencia.',
  under_review: 'Mercado Libre la está revisando.',
  paused_by_seller: 'La pausó la tienda.',
  moderation_penalty: 'Mercado Libre la penalizó en una moderación.',
};

// Los motivos que dicen que hay que corregirla, y los que dicen que Mercado Libre la frenó.
const NEEDS_FIX = ['waiting_for_patch', 'pending_documentation'];
const BLOCKED = ['forbidden', 'banned', 'freezed', 'suspended', 'held'];

const subStatus = (item: Obj) => arr(item.sub_status).filter((c): c is string => typeof c === 'string');

/** El motivo del estado, en palabras. Null: Mercado Libre no informa ninguno. */
export function statusReasonOf(item: Obj): string | null {
  const codes = arr(item.sub_status).filter((c): c is string => typeof c === 'string' && c.length > 0);
  if (codes.length === 0) return null;
  if (closedByChannelOf(item.status, item.sub_status)) {
    const rest = codes.filter((c) => c !== 'forbidden').map((c) => SUB_STATUS_TEXT[c] ?? `Motivo de Mercado Libre: ${c}.`);
    return ['Mercado Libre la finalizó por no cumplir sus políticas.', ...rest].join(' ');
  }
  return codes.map((c) => SUB_STATUS_TEXT[c] ?? `Motivo de Mercado Libre: ${c}.`).join(' ');
}

/**
 * El motivo de una moderación, en palabras de Mercado Libre: lo que pasó y,
 * si lo dice, cómo se resuelve. Acepta la lista de infracciones de la tienda
 * (se toma la más nueva de esa publicación) o una sola moderación. Null si la
 * respuesta no trae un motivo.
 */
export function moderationReasonOf(body: unknown, itemId?: string): string | null {
  if (!isObj(body)) return null;
  const list = arr(body.infractions).filter(isObj);
  // Las de esa publicación; una que no dice de cuál es vale, porque la lista ya se pidió por publicación.
  const mine = list.filter((i) => {
    const ids = [i.related_item_id, i.element_id, i.item_id].filter((id) => id !== undefined && id !== null).map(String);
    return !itemId || ids.length === 0 || ids.includes(itemId);
  });
  const newest = [...mine].sort((a, b) => String(b.date_created ?? '').localeCompare(String(a.date_created ?? '')))[0];
  const source = newest ?? (list.length === 0 ? body : null);
  if (!source) return null;
  const clean = (v: unknown) => str(typeof v === 'string' ? v.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ') : v);
  const reason = clean(source.reason);
  if (!reason) return null;
  const remedy = clean(source.remedy);
  const dot = (s: string) => (/[.!?]$/.test(s) ? s : `${s}.`);
  return (remedy && remedy !== reason ? `${dot(reason)} Cómo se resuelve, según Mercado Libre: ${dot(remedy)}` : dot(reason)).slice(0, 1000);
}

// Las marcas de calidad que Mercado Libre le pone a una publicación, en palabras.
const QUALITY_TAG_TEXT: Record<string, string> = {
  incomplete_technical_specs: 'le faltan datos de la ficha técnica',
  poor_quality_picture: 'la foto de portada no cumple lo que pide',
  poor_quality_thumbnail: 'la miniatura de la portada no cumple lo que pide',
  moderation_penalty: 'tiene una penalización por una moderación',
};

/**
 * El detalle de una publicación que Mercado Libre tiene en revisión o frenada:
 * sus códigos de motivo, lo que dice la moderación y las marcas de calidad.
 * Si no informa qué corregir, lo dice, para que nadie lo dé por leído.
 */
export function reviewDetailOf(item: Obj, moderation: string | null, needsFix: boolean): string {
  const codes = subStatus(item);
  const marks = tagsOf(item).flatMap((t) => (QUALITY_TAG_TEXT[t] ? [QUALITY_TAG_TEXT[t]] : []));
  const parts = [statusReasonOf(item) ?? ''];
  if (codes.length > 0) parts.push(`Código de Mercado Libre: ${codes.join(', ')}.`);
  if (moderation) parts.push(`${needsFix ? 'Qué hay que corregir, según Mercado Libre' : 'Motivo de la moderación'}: ${moderation}`);
  if (marks.length > 0) parts.push(`Marcas de Mercado Libre: ${marks.join(', ')}.`);
  if (!moderation && marks.length === 0) parts.push('Mercado Libre no informa por la API qué hay que corregir: se ve en su panel.');
  return parts.filter(Boolean).join(' ');
}

/** El motivo de la moderación de una publicación frenada. Null si Mercado Libre no lo da. */
async function moderationOf(accessToken: string, userId: string, itemId: string): Promise<string | null> {
  const id = encodeURIComponent(itemId);
  const infractions = await optional(() => mlGet(`/moderations/infractions/${encodeURIComponent(userId)}?related_item_id=${id}`, accessToken));
  return moderationReasonOf(infractions, itemId) ?? moderationReasonOf(await optional(() => mlGet(`/moderations/last_moderation/${id}`, accessToken)), itemId);
}

/** Las variantes de una publicación: su código, su SKU, su medida y el código de sus fotos. */
export function variationsOf(item: Obj): { id: number | string; sku: string | null; measure: string | null; photoIds: string[]; quantity: number | null }[] {
  return arr(item.variations).flatMap((v) => {
    if (!isObj(v) || (typeof v.id !== 'number' && typeof v.id !== 'string')) return [];
    const skuAttr = arr(v.attributes).find((a) => isObj(a) && a.id === SELLER_SKU);
    const sku = (isObj(skuAttr) ? attributeValue(skuAttr) : null) ?? str(v.seller_custom_field);
    const measure = arr(v.attribute_combinations)
      .map((c) => (isObj(c) ? attributeValue(c) : null))
      .filter((c): c is string => c !== null)
      .join(' / ');
    const photoIds = arr(v.picture_ids).flatMap((id) => (typeof id === 'string' && id ? [id] : typeof id === 'number' ? [String(id)] : []));
    return [{ id: v.id, sku, measure: measure || null, photoIds, quantity: num(v.available_quantity) }];
  });
}

/**
 * El precio publicado. Con un descuento activo, Mercado Libre muestra el
 * precio con descuento y deja el de antes en original_price.
 */
function listPriceOf(item: Obj): number | null {
  const price = num(item.price);
  const original = num(item.original_price);
  return original !== null && price !== null && original > price ? original : price;
}

// Las cuotas salen del tipo de publicación y de sus etiquetas. La Clásica no
// tiene, salvo la cuota promocionada, con interés bajo. La Premium tiene 6 sin
// interés, o 3, 9 o 12 con la etiqueta de su campaña.
export const PREMIUM = 'gold_pro';
export const CLASSIC = 'gold_special';
export const LOW_INTEREST_TAG = 'pcj-co-funded';
export const CAMPAIGN_TAG: Partial<Record<number, string>> = { 3: '3x_campaign', 9: '9x_campaign', 12: '12x_campaign' };
export const INSTALLMENT_TAGS = [LOW_INTEREST_TAG, ...Object.values(CAMPAIGN_TAG)] as string[];

export const tagsOf = (item: Obj): string[] => arr(item.tags).filter((t): t is string => typeof t === 'string');

/** Las cuotas de la publicación: 0 sin cuotas, 1 la cuota promocionada, o 3, 6, 9 o 12. */
export function installmentsOf(item: Obj): number | null {
  const type = str(item.listing_type_id);
  if (!type) return null;
  const tags = tagsOf(item);
  if (type === PREMIUM || type === 'gold_premium') {
    const campaign = Object.entries(CAMPAIGN_TAG).find(([, tag]) => tags.includes(tag!));
    return campaign ? Number(campaign[0]) : 6;
  }
  return tags.includes(LOW_INTEREST_TAG) ? LOW_INTEREST_PLAN : 0;
}

/** El descuento que ve el comprador, en %: con uno activo, el precio de antes queda en original_price. */
function discountOf(item: Obj): number | null {
  const price = num(item.price);
  const original = num(item.original_price);
  if (price === null) return null;
  return original !== null && original > price ? Math.round((1 - price / original) * 10_000) / 100 : 0;
}

/** Si está en Full: el stock lo maneja Mercado Libre en su depósito. */
export const inFull = (item: Obj): boolean => isObj(item.shipping) && item.shipping.logistic_type === 'fulfillment';

/** Si ofrece Envíos Flex, por sus etiquetas. Null si no tiene ninguna de las dos: la cuenta no usa Flex. */
export function flexOfItem(item: Obj): boolean | null {
  const tags = tagsOf(item);
  if (tags.includes('self_service_in')) return true;
  if (tags.includes('self_service_out')) return false;
  return null;
}

/**
 * El empaque que calcula Mercado Libre para el producto: sus datos PACKAGE_* o,
 * si no vinieron, las dimensiones del envío ("23x23x10,1680": cm y g).
 */
export function factoryPackageOf(item: Obj): ChannelPackage | null {
  const attrs = arr(item.attributes).filter(isObj);
  const amount = (id: string, unit: 'cm' | 'g'): number | null => {
    const a = attrs.find((x) => x.id === id);
    const raw = a ? attributeValue(a) : null;
    if (!raw) return null;
    const m = raw.replace(',', '.').match(/^([\d.]+)\s*(mm|cm|m|g|kg)?$/i);
    if (!m) return null;
    const n = Number(m[1]);
    const u = (m[2] ?? unit).toLowerCase();
    return u === 'mm' ? n / 10 : u === 'm' ? n * 100 : u === 'kg' ? n * 1000 : n;
  };
  const [height, width, length, weight] = [amount('PACKAGE_HEIGHT', 'cm'), amount('PACKAGE_WIDTH', 'cm'), amount('PACKAGE_LENGTH', 'cm'), amount('PACKAGE_WEIGHT', 'g')];
  if (height && width && length && weight) return { height, width, length, weight };
  const dims = isObj(item.shipping) ? str(item.shipping.dimensions) : null;
  const m = dims?.match(/^([\d.]+)x([\d.]+)x([\d.]+),([\d.]+)$/);
  return m ? { height: Number(m[1]), width: Number(m[2]), length: Number(m[3]), weight: Number(m[4]) } : null;
}

/** Una publicación de Mercado Libre en el formato neutro. Sin la descripción ni las visitas, que se piden aparte. */
export function parseItem(item: Obj): ChannelListing {
  const attributes: ChannelListing['attributes'] = [];
  let brand: string | null = null;
  let partNumber: string | null = null;
  let origin: string | null = null;
  const skus: string[] = [];
  const addSku = (sku: string | null) => {
    if (sku && !skus.includes(sku)) skus.push(sku);
  };

  for (const a of arr(item.attributes)) {
    if (!isObj(a)) continue;
    const id = str(a.id);
    const value = attributeValue(a);
    if (!id || !value) continue;
    // El empaque que calcula Mercado Libre no es un dato para cargar: va aparte.
    if (PACKAGE_IDS.includes(id) || INTERNAL_IDS.has(id)) continue;
    if (id === BRAND) brand = value;
    else if (id === PART_NUMBER) partNumber = value;
    else if (id === ORIGIN) origin = value;
    else if (id === SELLER_SKU) addSku(value);
    else attributes.push({ id, name: str(a.name) ?? id, value, ...(str(a.value_name) ? {} : arr(a.values).length > 1 ? { multiple: true } : {}) });
  }
  addSku(str(item.seller_custom_field));

  // Cada variante tiene su SKU y su medida, por ejemplo "STD" o "0.50".
  const measures: ChannelListing['measures'] = [];
  const variations = variationsOf(item);
  for (const v of variations) {
    addSku(v.sku);
    if (v.sku && v.measure) measures.push({ sku: v.sku, measure: v.measure });
  }

  const pictures = arr(item.pictures)
    .map((p) => (isObj(p) ? { id: str(p.id) ?? '', url: str(p.secure_url) ?? str(p.url) } : null))
    .filter((p): p is { id: string; url: string } => p !== null && p.url !== null);
  const photos = pictures.map((p) => p.url);
  const health = num(item.health);
  const skuAttr = arr(item.attributes).some((a) => isObj(a) && a.id === SELLER_SKU && attributeValue(a));

  return {
    externalId: String(item.id),
    url: str(item.permalink),
    title: str(item.title),
    description: null,
    price: listPriceOf(item),
    installments: installmentsOf(item),
    discount: discountOf(item),
    status: statusOf(item.status, item.sub_status),
    statusReason: statusReasonOf(item),
    statusNeedsFix: subStatus(item).some((c) => NEEDS_FIX.includes(c)),
    statusBlocked: subStatus(item).some((c) => BLOCKED.includes(c)),
    closedByChannel: closedByChannelOf(item.status, item.sub_status),
    sold: num(item.sold_quantity),
    quantity: num(item.available_quantity),
    stockInChannel: inFull(item),
    // Solo si vinieron las etiquetas: sin pedirlas, no se sabe.
    ...('tags' in item ? { flex: flexOfItem(item) } : {}),
    visits90d: null,
    photos,
    photoIds: pictures.map((p) => p.id),
    hasVideo: str(item.video_id) !== null,
    quality: health === null ? null : Math.round(Math.min(Math.max(health, 0), 1) * 100),
    categoryId: str(item.category_id),
    categoryName: null,
    brand,
    partNumber,
    origin,
    skus,
    measures,
    variations: variations.map((v) => ({ sku: v.sku, measure: v.measure, photoIds: v.photoIds, variationId: String(v.id), quantity: v.quantity })),
    attributes,
    attributeCount: attributes.length + [brand, partNumber, origin].filter(Boolean).length + (skuAttr ? 1 : 0),
    updatedAt: str(item.last_updated),
    // En el modelo de producto de usuario: las publicaciones del mismo producto comparten sus fotos.
    channelProductId: str(item.user_product_id),
    channelFamilyName: str(item.family_name),
    factoryPackage: factoryPackageOf(item),
    // Solo si vino el dato: sin pedirlo, no se sabe cuál tiene.
    ...('sale_terms' in item ? { warranty: warrantyOf(item) } : {}),
  };
}

/** Corre las tareas de a pocas a la vez, para no pasarse del límite de Mercado Libre. */
async function inParallel(tasks: (() => Promise<void>)[], limit = PARALLEL): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < tasks.length) await tasks[next++]();
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
}

/** Un dato que puede faltar: si falla, queda vacío. Una llave vencida o "demasiados pedidos" sí cortan. */
async function optional<T>(read: () => Promise<T | null>): Promise<T | null> {
  try {
    return await read();
  } catch (e) {
    if (e instanceof MercadoLibreRequestError && (e.status === 401 || e.status === 429)) throw e;
    return null;
  }
}

// Los nombres de las categorías no cambian: se guardan mientras dure el servidor.
const categoryNames = new Map<string, string | null>();

async function categoryName(accessToken: string, id: string): Promise<string | null> {
  const known = mercadolibreCatalog.category(id);
  if (known) return known.name;
  if (categoryNames.has(id)) return categoryNames.get(id) ?? null;
  const body = await optional(() => mlGet(`/categories/${encodeURIComponent(id)}`, accessToken));
  const name = isObj(body) ? str(body.name) : null;
  categoryNames.set(id, name);
  return name;
}

// Las visitas de varias publicaciones van en un solo pedido. Si Mercado Libre
// no lo acepta, se piden de a una, y no se vuelve a probar mientras dure el servidor.
let visitsTogether = true;

const isoDay = (d: Date) => d.toISOString().slice(0, 10);

/** Visitas de los últimos 90 días de cada publicación. Las que no se pudieron leer no están. */
async function visitsOf(accessToken: string, ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (ids.length === 0) return out;
  if (visitsTogether) {
    const now = new Date();
    const from = isoDay(new Date(now.getTime() - VISIT_DAYS * 86_400_000));
    const q = new URLSearchParams({ ids: ids.join(','), date_from: from, date_to: isoDay(now) });
    try {
      const body = await mlGet(`/items/visits?${q.toString()}`, accessToken);
      const list = Array.isArray(body) ? body : isObj(body) ? arr(body.results) : [];
      for (const v of list) {
        if (!isObj(v)) continue;
        const id = str(v.item_id) ?? str(v.id);
        const total = num(v.total_visits);
        if (id && total !== null) out.set(id, total);
      }
      if (out.size > 0) return out;
    } catch (e) {
      if (e instanceof MercadoLibreRequestError && (e.status === 401 || e.status === 429)) throw e;
    }
    visitsTogether = false;
  }
  const tasks = ids.map((id) => async () => {
    const body = await optional(() => mlGet(`/items/${encodeURIComponent(id)}/visits/time_window?last=${VISIT_DAYS}&unit=day`, accessToken));
    const total = isObj(body) ? num(body.total_visits) : null;
    if (total !== null) out.set(id, total);
  });
  await inParallel(tasks);
  return out;
}

/** Las visitas por día de Mercado Libre, en el formato neutro. */
export function parseDailyVisits(body: unknown): { day: string; visits: number }[] | null {
  if (!isObj(body)) return null;
  const out: { day: string; visits: number }[] = [];
  for (const r of arr(body.results)) {
    if (!isObj(r)) continue;
    const day = str(r.date)?.slice(0, 10);
    const visits = num(r.total);
    if (day && /^\d{4}-\d{2}-\d{2}$/.test(day) && visits !== null && visits >= 0) out.push({ day, visits: Math.round(visits) });
  }
  return out.sort((a, b) => a.day.localeCompare(b.day));
}

/** Solo para las pruebas: vuelve a probar el pedido de visitas conjunto. */
export function resetVisitsTogether() {
  visitsTogether = true;
}

function searchPath(userId: string, params: Record<string, string>): string {
  return `/users/${encodeURIComponent(userId)}/items/search?${new URLSearchParams(params).toString()}`;
}

function results(body: unknown): string[] {
  return isObj(body) ? arr(body.results).filter((r): r is string => typeof r === 'string') : [];
}

function total(body: unknown): number {
  return (isObj(body) && isObj(body.paging) && num(body.paging.total)) || 0;
}

async function idsWithStatus(accessToken: string, userId: string, status: ListingStatus): Promise<string[]> {
  const first = await mlGet(searchPath(userId, { status, limit: String(PAGE), offset: '0' }), accessToken);
  const count = total(first);
  const ids = results(first);
  if (count <= OFFSET_MAX) {
    for (let offset = PAGE; offset < count; offset += PAGE) {
      const page = results(await mlGet(searchPath(userId, { status, limit: String(PAGE), offset: String(offset) }), accessToken));
      if (page.length === 0) break;
      ids.push(...page);
    }
    return ids;
  }
  // Muchas: se recorren con scroll_id, desde el principio.
  const scanned: string[] = [];
  let scrollId: string | null = null;
  for (let i = 0; i < SCAN_PAGES_MAX; i++) {
    const params: Record<string, string> = { status, search_type: 'scan', limit: String(PAGE) };
    if (scrollId) params.scroll_id = scrollId;
    const body = await mlGet(searchPath(userId, params), accessToken);
    const page = results(body);
    if (page.length === 0) break;
    scanned.push(...page);
    scrollId = isObj(body) ? str(body.scroll_id) : null;
    if (!scrollId || scanned.length >= count) break;
  }
  return scanned;
}

// ───────────────────────────── Familias ─────────────────────────────

// En el modelo de producto de usuario cada medida es un producto del vendedor,
// con sus publicaciones, y los productos con el mismo nombre de familia quedan
// juntos. No hay un pedido con todas las familias del vendedor: se sale de cada
// producto, en tres pasos.
//   /user-products/{producto}                       → family_id y el sitio
//   /sites/{sitio}/user-products-families/{familia} → user_products_ids
//   /users/{vendedor}/items/search?user_product_id= → las publicaciones

// Las publicaciones de la familia que se buscan: las finalizadas no vuelven.
const FAMILY_STATUSES: ListingStatus[] = ['active', 'paused'];

const idText = (v: unknown): string | null => (typeof v === 'number' && Number.isFinite(v) ? String(v) : str(v));

/** Las publicaciones de esos productos del vendedor, activas o pausadas. */
export async function listingsOfProducts(accessToken: string, userId: string, productIds: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const status of FAMILY_STATUSES) {
    for (let offset = 0; offset < OFFSET_MAX; offset += PAGE) {
      const params = { user_product_id: productIds.join(','), status, limit: String(PAGE), offset: String(offset) };
      const body = await mlGet(searchPath(userId, params), accessToken);
      const page = results(body);
      for (const id of page) if (!out.includes(id)) out.push(id);
      if (page.length < PAGE || offset + PAGE >= total(body)) break;
    }
  }
  return out;
}

/** Las publicaciones activas o pausadas de cada producto: sus opciones de venta. */
async function listOptions(accessToken: string, userId: string, productIds: string[]): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const unique = [...new Set(productIds)];
  const tasks = unique.map((productId) => async () => {
    const ids = await optional(() => listingsOfProducts(accessToken, userId, [productId]));
    if (ids) out.set(productId, ids);
  });
  await inParallel(tasks);
  return out;
}

/** La familia de cada producto, leyendo cada familia una sola vez. */
async function readFamilies(accessToken: string, userId: string, productIds: string[]): Promise<Map<string, ChannelFamily | null>> {
  const out = new Map<string, ChannelFamily | null>();
  const families = new Map<string, Promise<ChannelFamily | null>>();
  const familyOf = (site: string, familyId: string) => {
    if (!families.has(familyId)) {
      families.set(
        familyId,
        optional(async () => {
          const body = await mlGet(`/sites/${encodeURIComponent(site)}/user-products-families/${encodeURIComponent(familyId)}`, accessToken);
          const members = isObj(body) ? arr(body.user_products_ids).flatMap((id) => idText(id) ?? []) : [];
          if (members.length === 0) return null;
          return { familyId, channelProductIds: members, listingIds: await listingsOfProducts(accessToken, userId, members) };
        }),
      );
    }
    return families.get(familyId)!;
  };
  const tasks = [...new Set(productIds)].map((productId) => async () => {
    const body = await optional(() => mlGet(`/user-products/${encodeURIComponent(productId)}`, accessToken));
    if (!isObj(body)) return;
    const familyId = idText(body.family_id);
    if (!familyId) {
      out.set(productId, null);
      return;
    }
    // El sitio va en el producto; si no, son las primeras letras de su código, como MLA en MLAU123.
    const site = str(body.site_id) ?? productId.slice(0, 3);
    const family = await familyOf(site, familyId);
    if (family) out.set(productId, family.channelProductIds.includes(productId) ? family : { ...family, channelProductIds: [productId, ...family.channelProductIds] });
  });
  await inParallel(tasks);
  return out;
}

export const mercadolibreListings: ChannelListings = {
  async countByStatus(accessToken, userId) {
    const [active, paused, closed] = await Promise.all(
      (['active', 'paused', 'closed'] as const).map(async (status) =>
        total(await mlGet(searchPath(userId, { status, limit: '1' }), accessToken)),
      ),
    );
    return { active, paused, closed };
  },

  async listIds(accessToken, userId, statuses) {
    const out: string[] = [];
    for (const status of statuses) {
      for (const id of await idsWithStatus(accessToken, userId, status)) if (!out.includes(id)) out.push(id);
    }
    return out;
  },

  async readDailyVisits(accessToken, listingId, days) {
    if (!/^[A-Z]{3}\d{1,15}$/.test(listingId)) return null;
    try {
      const body = await mlGet(`/items/${listingId}/visits/time_window?last=${Math.max(1, Math.min(days, 150))}&unit=day`, accessToken);
      return parseDailyVisits(body);
    } catch (e) {
      if (e instanceof MercadoLibreRequestError && e.status === 404) return null;
      // Con lo que respondió, para saber por qué no las da.
      if (e instanceof MercadoLibreRequestError && e.body !== null && e.body !== undefined) {
        throw new MercadoLibreRequestError(`${e.message.replace(/\.$/, '')}: ${JSON.stringify(e.body).slice(0, 300)}`, e.status, e.body);
      }
      throw e;
    }
  },

  async readListings(accessToken, userId, ids, opts) {
    const wanted = [...new Set(ids)].slice(0, BULK_MAX);
    // Solo las propias: las de otra cuenta quedan como no leídas.
    const own = (await readItems(accessToken, wanted, ITEM_FIELDS, { allAttributes: true })).filter(
      (item) => item.seller_id === undefined || item.seller_id === null || String(item.seller_id) === userId,
    );
    const listings = own.map(parseItem);
    const rawOf = new Map(own.map((item) => [String(item.id), item]));
    const visits = await visitsOf(accessToken, listings.map((l) => l.externalId));
    const tasks: (() => Promise<void>)[] = [];
    for (const l of listings) {
      l.visits90d = visits.get(l.externalId) ?? null;
      // De las que Mercado Libre frenó, el motivo de la moderación en sus palabras.
      // De las que tiene en revisión o pide corregir, también: qué hay que corregir.
      const inReview = l.status === 'UNDER_REVIEW' || l.statusNeedsFix === true;
      if (l.statusBlocked || l.closedByChannel || inReview) {
        tasks.push(async () => {
          l.moderationReason = await moderationOf(accessToken, userId, l.externalId);
          // El motivo va también con el estado, para que se vea en todos lados donde se muestra.
          const raw = rawOf.get(l.externalId);
          if (inReview && !l.closedByChannel && raw) l.statusReason = reviewDetailOf(raw, l.moderationReason, l.statusNeedsFix === true);
          else if (l.moderationReason) l.statusReason = `${l.statusReason ?? ''} Motivo de la moderación: ${l.moderationReason}`.trim();
        });
      } else l.moderationReason = null;
      if (opts?.description && !opts.description(l)) continue;
      const id = encodeURIComponent(l.externalId);
      tasks.push(async () => {
        const body = await optional(() => mlGet(`/items/${id}/description`, accessToken));
        l.description = isObj(body) ? str(body.plain_text) : null;
      });
    }
    for (const categoryId of new Set(listings.map((l) => l.categoryId).filter((c): c is string => c !== null))) {
      tasks.push(async () => {
        const name = await categoryName(accessToken, categoryId);
        for (const l of listings) if (l.categoryId === categoryId) l.categoryName = name;
      });
    }
    await inParallel(tasks);
    const found = new Set(listings.map((l) => l.externalId));
    return { listings, missing: wanted.filter((id) => !found.has(id)) };
  },

  readFamilies,
  listOptions,
};
