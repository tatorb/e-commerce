import { MercadoLibreRequestError, mlGet, mlSend } from './http';
import { readVariantInfo } from './family-repair';
import { CAMPAIGN_TAG, CLASSIC, inFull, installmentsOf, INSTALLMENT_TAGS, listingsOfProducts, LOW_INTEREST_TAG, PREMIUM, tagsOf, variationsOf } from './listings';
import { measureText, variantKey, type VariantLike } from '@/domain/media';
import { formatPrice } from '@/domain/money';
import { isInstallmentPlan, LOW_INTEREST_PLAN } from '@/domain/pricing';
import { campaignPrice, dealPrice } from '@/domain/promotions';
import { JOIN_BY_TYPE, JOIN_WITH_PRICE, needsDetail, NEEDS_OFFER, parsePromotions, readRef, withDetail } from './promotions';
import { MAX_QUANTITY, quantityKey } from '@/domain/quantities';
import { warrantyTerms, withWarranty } from './warranty';
import {
  PublishError,
  type ChannelAttributeUpdate,
  type ChannelCampaign,
  type ChannelCreated,
  type ChannelNewListing,
  type ChannelPicture,
  type ChannelPromotions,
  type ChannelPublisher,
  type ChannelStatusChange,
  DISCOUNT_NOT_READY_TEXT,
  LOW_DISCOUNT_TEXT,
} from '../publish-types';

// Subir a Mercado Libre el título y la descripción de una publicación propia.
// Si Mercado Libre no acepta el cambio, se explica por qué en castellano.

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v);

// Lo que se dice cuando la automatización de precios de Mercado Libre no deja cambiar el precio.
export const PRICE_AUTOMATED =
  'Esta publicación tiene prendida la automatización de precios de Mercado Libre. Apagala allá para cambiar el precio desde la app.';

// De qué trata un motivo conocido, para elegir los que corresponden a cada cambio.
type Topic = 'automation' | 'catalog' | 'title' | 'description' | 'measures' | 'quantity' | 'price' | 'pictures' | 'status';

// Los motivos que más aparecen, de los más puntuales a los más generales. detail:
// "cause" suma lo que dice Mercado Libre; "raw", además, la respuesta completa.
type Known = { pattern: RegExp; message: string; topic: Topic; detail?: 'cause' | 'raw' };
const KNOWN: Known[] = [
  { pattern: /item\.price\.not_modifiable|dynamic pricing/i, message: PRICE_AUTOMATED, topic: 'automation' },
  {
    pattern: /attributes? \[[^\]]*\] (is|are) (all )?required|missing_(conditional_|catalog_)?required/i,
    message: 'Mercado Libre pide datos de catálogo que faltan.',
    topic: 'catalog',
    detail: 'cause',
  },
  // En el título va el motivo tal cual y la respuesta completa: hay rechazos que no se entienden sin ella.
  { pattern: /title.*not_modifiable|title.*modif/i, message: 'Mercado Libre no deja cambiar el título.', topic: 'title', detail: 'raw' },
  // Muy corto: item.title.minimum_length, antes que el de muy largo.
  { pattern: /title.*(minimum|short)/i, message: 'Mercado Libre pide un título con más detalle del producto.', topic: 'title', detail: 'raw' },
  { pattern: /title.*(length|max|long)/i, message: 'El título es más largo de lo que acepta la categoría en Mercado Libre.', topic: 'title', detail: 'raw' },
  { pattern: /title/i, message: 'Mercado Libre no aceptó el título.', topic: 'title', detail: 'raw' },
  { pattern: /description.*(length|max|long)/i, message: 'La descripción es más larga de lo que acepta Mercado Libre.', topic: 'description' },
  {
    pattern: /description.*(html|tag|link|url|mail|phone|contact)/i,
    message: 'Mercado Libre no acepta links, mails, teléfonos ni etiquetas HTML en la descripción.',
    topic: 'description',
  },
  { pattern: /description/i, message: 'Mercado Libre no aceptó la descripción.', topic: 'description' },
  // En las medidas, la cantidad, el precio, las fotos y los datos de catálogo, el detalle dice cuál fue.
  { pattern: /item\.variations|field variations/i, message: 'Mercado Libre no aceptó las medidas.', topic: 'measures', detail: 'cause' },
  { pattern: /available_quantity|quantity|stock/i, message: 'Mercado Libre no aceptó la cantidad.', topic: 'quantity', detail: 'cause' },
  { pattern: /item\.price|price/i, message: 'Mercado Libre no aceptó el precio.', topic: 'price', detail: 'cause' },
  { pattern: /picture|image/i, message: 'Mercado Libre no aceptó las fotos.', topic: 'pictures', detail: 'cause' },
  { pattern: /attribute/i, message: 'Mercado Libre no aceptó un dato de catálogo.', topic: 'catalog', detail: 'cause' },
  { pattern: /under_review/i, message: 'La publicación está en revisión en Mercado Libre: no se puede cambiar por ahora.', topic: 'status' },
  { pattern: /\bclosed\b/i, message: 'La publicación está finalizada en Mercado Libre: no se puede cambiar.', topic: 'status' },
  // Otro estado: no se sabe cuál, así que no se dice "finalizada".
  { pattern: /item\.status|\bstatus\b/i, message: 'Mercado Libre no deja este cambio por el estado de la publicación.', topic: 'status', detail: 'cause' },
];

const text = (v: unknown): string => (typeof v === 'string' ? v : '');

/**
 * Las causas que frenan el cambio. Mercado Libre marca cada una con type:
 * "error" frena y "warning" solo avisa. Sin type, cuenta como error.
 */
function blockingCauses(body: unknown): Obj[] {
  const all = isObj(body) && Array.isArray(body.cause) ? body.cause.filter(isObj) : [];
  return all.filter((c) => c.type !== 'warning');
}

/** Lo que explica Mercado Libre del rechazo, tal cual lo manda, sin los avisos. */
function detailOf(body: unknown): string | null {
  return blockingCauses(body).map((c) => text(c.message)).find(Boolean) ?? (text(isObj(body) ? body.message : null) || null);
}

/**
 * El primer motivo conocido del rechazo y lo que dice Mercado Libre de él. Se
 * mira cada causa que frena, en el orden en que llegan, con su código y su
 * texto; al final, el error y el mensaje generales.
 */
function findKnown<T extends { pattern: RegExp }>(body: unknown, list: T[]): { known: T | null; detail: string | null } {
  const sources = [
    ...blockingCauses(body).map((c) => ({ said: `${text(c.code)} ${text(c.message)}`, message: text(c.message) || null })),
    ...(isObj(body) ? [{ said: `${text(body.error)} ${text(body.message)}`, message: text(body.message) || null }] : []),
  ];
  for (const s of sources) {
    const known = list.find((k) => k.pattern.test(s.said));
    if (known) return { known, detail: s.message ?? detailOf(body) };
  }
  return { known: null, detail: detailOf(body) };
}

const explained = (message: string, detail: string | null) => (detail ? `${message.slice(0, -1)}: ${detail}` : message);
const fullBody = (body: unknown) =>
  body !== null && body !== undefined && JSON.stringify(body) !== '{}' ? ` Respuesta completa: ${JSON.stringify(body).slice(0, 600)}` : '';

/** El motivo, en castellano, de por qué Mercado Libre no aceptó el cambio. */
export function rejectionMessage(status: number, body: unknown): string {
  if (status === 403) return 'La aplicación de Mercado Libre no tiene permiso para modificar publicaciones. Revisá que tenga el permiso de escritura y volvé a conectar la tienda.';
  if (status === 404) return 'Mercado Libre no encontró la publicación.';
  const { known, detail } = findKnown(body, KNOWN);
  if (known?.detail === 'raw') return `${explained(known.message, detail)}${fullBody(body)}`;
  if (known) return known.detail === 'cause' ? explained(known.message, detail) : known.message;
  // Un motivo que no se conoce: va con la respuesta completa, para poder entenderlo.
  const raw = fullBody(body);
  return detail ? `Mercado Libre no lo aceptó: ${detail}${raw}` : `Mercado Libre no lo aceptó (código ${status}).${raw}`;
}

/**
 * Si Mercado Libre aceptó el pedido pero avisa que no cambió el precio porque
 * la publicación tiene la automatización de precios: el aviso llega en warnings.
 */
function priceIgnored(res: unknown): boolean {
  const notes = isObj(res) ? [res.warnings, res.cause].flatMap((list) => (Array.isArray(list) ? list.filter(isObj) : [])) : [];
  return notes.some((w) => /item\.price\.not_modifiable/i.test(text(w.code)) || /dynamic pricing/i.test(text(w.message)));
}

/** Si Mercado Libre falló al hacer un cambio: no se sabe si lo hizo, y el aviso lo dice. */
const changeUnknown = (e: unknown): e is MercadoLibreRequestError => e instanceof MercadoLibreRequestError && e.changeUnknown;

// Una llave vencida o "demasiados pedidos" siguen como error de conexión.
function translated(e: unknown): unknown {
  if (changeUnknown(e)) return new PublishError(e.message);
  return e instanceof MercadoLibreRequestError && e.status !== 401 && e.status !== 429 ? new PublishError(rejectionMessage(e.status, e.body)) : e;
}

/**
 * Si Mercado Libre rechaza por el estado de la publicación, el estado y el
 * subestado que tiene ahora, leídos en el momento: la app puede no saberlo todavía.
 */
async function statusNow(e: unknown, id: string, token: string): Promise<string | undefined> {
  if (!(e instanceof MercadoLibreRequestError) || !isObj(e.body) || e.body.error !== 'item.status.invalid') return undefined;
  try {
    const item = await mlGet(`/items/${id}?attributes=status,sub_status`, token);
    if (!isObj(item)) return undefined;
    const sub = Array.isArray(item.sub_status) && item.sub_status.length > 0 ? item.sub_status.join(', ') : 'ninguno';
    return `Estado en Mercado Libre ahora: status ${String(item.status ?? 'sin dato')}, sub_status ${sub}.`;
  } catch {
    return undefined;
  }
}

/**
 * Un rechazo con la respuesta completa de Mercado Libre: el pedido que se
 * hizo, el código HTTP y el cuerpo (message, error y cause). Hay rechazos que
 * solo se entienden con todo eso. what: "la descripción", "las fotos".
 */
function fullRejection(what: 'description' | 'pictures', method: 'PUT' | 'POST', path: string, e: unknown, before?: string): unknown {
  if (!(e instanceof MercadoLibreRequestError) || e.status === 401 || e.status === 429) return e;
  const body = e.body === null || e.body === undefined ? 'sin cuerpo' : typeof e.body === 'string' ? e.body.slice(0, 1500) : JSON.stringify(e.body).slice(0, 1500);
  const request = `Pedido: ${method} ${path}. Código HTTP ${e.status}. Respuesta: ${body}${before ? ` ${before}` : ''}`;
  if (e.changeUnknown) return new PublishError(`${e.message} ${request}`);
  const it = what === 'description' ? 'la descripción' : 'las fotos';
  const generic = `Mercado Libre no aceptó ${it}.`;
  // Un motivo conocido va explicado en castellano; si no, el genérico.
  const { known, detail } = findKnown(
    e.body,
    KNOWN.filter((k) => k.topic === what || k.topic === 'status'),
  );
  const reason = known && known.message !== generic ? known.message.slice(0, -1) : e.status === 403 ? `Mercado Libre no dejó cambiar ${it}` : generic.slice(0, -1);
  return new PublishError(`${reason}${detail ? `: ${detail}` : ''}. ${request}`);
}

/** El rechazo de la descripción, con la respuesta completa. */
export function descriptionRejected(method: 'PUT' | 'POST', path: string, e: unknown, before?: string): unknown {
  return fullRejection('description', method, path, e, before);
}

/** Manda un cambio de fotos: si Mercado Libre no lo acepta, el rechazo va con la respuesta completa. */
async function sendPictures(method: 'PUT' | 'POST', path: string, token: string, body: unknown): Promise<unknown> {
  try {
    return await mlSend(method, path, token, body);
  } catch (e) {
    throw fullRejection('pictures', method, path, e);
  }
}

/**
 * El rechazo de algo puntual, como las cuotas o el descuento: lo que no
 * aceptó y el detalle que manda Mercado Libre.
 */
/** Mercado Libre todavía no toma la publicación como candidata a un descuento: pasa unos segundos después de sacarle otro. */
function notReady(e: unknown): boolean {
  return e instanceof MercadoLibreRequestError && /no candidates found/i.test(`${e.message} ${JSON.stringify(e.body ?? '')}`);
}

function rejectedAs(what: string, e: unknown, opts: { raw?: boolean } = {}): unknown {
  if (!(e instanceof MercadoLibreRequestError) || e.status === 401 || e.status === 429) return e;
  if (e.changeUnknown) return new PublishError(e.message);
  if (e.status === 404) return new PublishError('Mercado Libre no encontró la publicación.');
  const detail = detailOf(e.body);
  // Con raw, la respuesta completa de Mercado Libre va en el mensaje, para entender rechazos que no se conocen.
  const raw = opts.raw && e.body !== null && e.body !== undefined ? ` Respuesta completa: ${JSON.stringify(e.body).slice(0, 600)}` : '';
  if (detail) return new PublishError(`Mercado Libre no aceptó ${what}: ${detail}${raw}`);
  return new PublishError((e.status === 403 ? `Mercado Libre no deja cambiar ${what} con esta cuenta.` : `Mercado Libre no aceptó ${what} (código ${e.status}).`) + raw);
}

async function send(method: 'PUT' | 'POST', path: string, token: string, body: unknown): Promise<unknown> {
  try {
    return await mlSend(method, path, token, body);
  } catch (e) {
    throw translated(e);
  }
}

async function get(path: string, token: string): Promise<unknown> {
  try {
    return await mlGet(path, token);
  } catch (e) {
    throw translated(e);
  }
}

const sameSku = (a: string | null, b: string | null) => !!a && !!b && a.trim().toUpperCase() === b.trim().toUpperCase();
const sameMeasure = (a: string | null, b: string | null) => measureText(a) !== null && measureText(a) === measureText(b);

/**
 * La medida de la ficha de una variante: la que tiene el mismo SKU y la misma
 * medida; si no, la única con ese SKU, o la única con esa medida.
 */
function variantOf<T extends VariantLike>(list: T[], v: VariantLike): T | undefined {
  const key = variantKey(v);
  const exact = key ? list.find((x) => variantKey(x) === key) : undefined;
  if (exact) return exact;
  const bySku = list.filter((x) => sameSku(x.sku, v.sku));
  if (bySku.length === 1) return bySku[0];
  const byMeasure = (bySku.length > 1 ? bySku : list).filter((x) => sameMeasure(x.measure, v.measure));
  return byMeasure.length === 1 ? byMeasure[0] : undefined;
}

// Los motivos más comunes al cambiar el estado, antes que los generales.
const STATUS_KNOWN: { pattern: RegExp; message: string }[] = [
  { pattern: /quantity|stock/i, message: 'No tiene stock en Mercado Libre: cargale stock para reactivarla.' },
  { pattern: /under_review/i, message: 'La publicación está en revisión en Mercado Libre: no se puede cambiar por ahora.' },
  { pattern: /deleted|delete/i, message: 'Mercado Libre solo deja eliminar publicaciones finalizadas.' },
  { pattern: /relist/i, message: 'Mercado Libre no deja republicar esta publicación.' },
];

/** Lo mismo que send, con los motivos de los cambios de estado. */
async function sendStatus(method: 'PUT' | 'POST', path: string, token: string, body: unknown, exact = false): Promise<unknown> {
  try {
    return await mlSend(method, path, token, body);
  } catch (e) {
    if (e instanceof MercadoLibreRequestError && !e.changeUnknown && ![401, 403, 404, 429].includes(e.status)) {
      const { known } = findKnown(e.body, STATUS_KNOWN);
      if (known) throw new PublishError(exact ? `${known.message} (código ${e.status})${fullBody(e.body)}` : known.message);
    }
    throw translated(e);
  }
}

const STATUS_BODY: Record<ChannelStatusChange, Obj> = {
  pause: { status: 'paused' },
  activate: { status: 'active' },
  close: { status: 'closed' },
  // Solo las finalizadas: después no se pueden recuperar.
  delete: { deleted: 'true' },
};

/** Las fotos como las pide Mercado Libre: los archivos se suben antes y quedan por su código. */
async function picturesBody(token: string, pictures: ChannelPicture[]): Promise<({ id: string } | { source: string })[]> {
  const out: ({ id: string } | { source: string })[] = [];
  for (const p of pictures) {
    if (p.kind === 'existing') out.push({ id: p.id });
    else if (p.kind === 'link') out.push({ source: p.url });
    else {
      const form = new FormData();
      form.append('file', new Blob([p.data as BlobPart], { type: p.type }), p.name);
      const body = await sendPictures('POST', '/pictures/items/upload', token, form);
      const id = isObj(body) && typeof body.id === 'string' ? body.id : null;
      if (!id) throw new PublishError('Mercado Libre no devolvió el código de una foto subida.');
      out.push({ id });
    }
  }
  return out;
}

/** El código de cada foto, en orden, de lo que respondió Mercado Libre. */
function pictureIdsOf(body: unknown): string[] | null {
  if (!isObj(body) || !Array.isArray(body.pictures)) return null;
  const ids = body.pictures.map((p) => (isObj(p) && typeof p.id === 'string' ? p.id : null));
  return ids.every((id): id is string => id !== null) ? ids : null;
}

const LISTING_TYPE_ID: Record<string, string> = { clasica: CLASSIC, premium: PREMIUM };

// ───────────────────────────── El descuento ─────────────────────────────

// Lo que acepta Mercado Libre en un descuento propio, en %, y cuántos días puede durar.
const DISCOUNT_RANGE = { min: 5, max: 80 };
const DISCOUNT_DAYS = 14;

// La hora de cada sitio, para las fechas del descuento. Mercado Libre las pide sin zona.
const SITE_TIME_ZONE: Record<string, string> = {
  MLA: 'America/Argentina/Buenos_Aires',
  MLB: 'America/Sao_Paulo',
  MLM: 'America/Mexico_City',
  MLC: 'America/Santiago',
  MCO: 'America/Bogota',
  MLU: 'America/Montevideo',
  MPE: 'America/Lima',
};

/** La fecha y hora en esa zona, como la pide Mercado Libre: 2026-10-23T00:00:00. */
function wallClock(d: Date, timeZone: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(d);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? '00';
  return `${part('year')}-${part('month')}-${part('day')}T${part('hour')}:${part('minute')}:${part('second')}`;
}

/** El momento de una fecha y hora de esa zona. */
function fromWallClock(text: string, timeZone: string): Date {
  const guess = new Date(`${text}Z`);
  const offset = Date.parse(`${wallClock(guess, timeZone)}Z`) - guess.getTime();
  return new Date(guess.getTime() - offset);
}

/** Desde hoy a la mañana hasta el último minuto del día 14, en la hora del sitio. */
export function discountDates(externalId: string, now: Date): { start: string; finish: string; until: Date } {
  const timeZone = SITE_TIME_ZONE[externalId.slice(0, 3).toUpperCase()] ?? SITE_TIME_ZONE.MLA;
  const today = wallClock(now, timeZone).slice(0, 10);
  const last = new Date(`${today}T00:00:00Z`);
  last.setUTCDate(last.getUTCDate() + DISCOUNT_DAYS - 1);
  const finish = `${last.toISOString().slice(0, 10)}T23:59:59`;
  return { start: `${today}T00:00:00`, finish, until: fromWallClock(finish, timeZone) };
}

/**
 * Las promociones de la publicación. Sin ninguna, Mercado Libre puede
 * responder que no la encuentra. Con details, las invitaciones se completan
 * con lo que hace falta para sumarse desde la app.
 */
async function promotionsOf(id: string, token: string, details = false): Promise<ChannelPromotions> {
  let promotions: ChannelPromotions;
  try {
    promotions = parsePromotions(await mlGet(`/seller-promotions/items/${id}?app_version=v2`, token));
  } catch (e) {
    if (e instanceof MercadoLibreRequestError && e.status === 404) return parsePromotions([]);
    throw e;
  }
  if (!details) return promotions;
  const campaigns: ChannelCampaign[] = [];
  for (const c of promotions.campaigns) {
    const ref = needsDetail(c);
    if (!ref) {
      campaigns.push(c);
      continue;
    }
    const query = new URLSearchParams({ promotion_type: ref.type, item_id: decodeURIComponent(id), app_version: 'v2' });
    const raw = await mlGet(`/seller-promotions/promotions/${encodeURIComponent(ref.promotion)}/items?${query}`, token).catch((e) => {
      // Sin el detalle se ve igual, pero no se puede sumar desde la app.
      if (e instanceof MercadoLibreRequestError && e.status !== 401 && e.status !== 429) return null;
      throw e;
    });
    campaigns.push(withDetail(c, ref, raw));
  }
  return { ...promotions, campaigns };
}

/**
 * Si la publicación tiene un descuento propio puesto o por empezar. La que
 * solo puede llevar uno figura como candidata: ahí no hay nada para sacar.
 */
async function hasDiscount(id: string, token: string): Promise<boolean> {
  try {
    return (await promotionsOf(id, token)).current !== null;
  } catch (e) {
    throw rejectedAs('el descuento', e);
  }
}

// Mercado Libre no acepta un descuento chico para los precios que tuvo la publicación.
const notCredible = (e: unknown) => e instanceof MercadoLibreRequestError && /credib/i.test(JSON.stringify(e.body ?? ''));

/** Por qué no aceptó el descuento, con el precio con descuento más alto que acepta si lo informa. */
async function notCredibleMessage(id: string, token: string): Promise<string> {
  const why = 'Mercado Libre no acepta este descuento porque le parece chico para los precios que tuvo la publicación.';
  const max = await promotionsOf(id, token).then(
    (p) => p.discount?.maxPrice ?? null,
    () => null,
  );
  return max ? `${why} El precio con descuento tiene que ser de ${formatPrice(max)} o menos.` : why;
}

/** Saca el descuento propio. Si Mercado Libre ya no lo tiene, no hay nada que sacar. */
async function removeDiscount(id: string, token: string): Promise<void> {
  try {
    await mlSend('DELETE', `/seller-promotions/items/${id}?promotion_type=PRICE_DISCOUNT&app_version=v2`, token);
  } catch (e) {
    const gone = e instanceof MercadoLibreRequestError && (e.status === 404 || /no offers? found/i.test(detailOf(e.body) ?? ''));
    if (!gone) throw e;
  }
}

/**
 * Si la cuenta está en el modelo de "precio por variación": cada medida es una
 * publicación aparte, sin título propio (Mercado Libre lo arma), agrupadas por
 * nombre de familia. Si no se puede saber, se crea como siempre.
 */
async function separateVariants(token: string): Promise<boolean> {
  try {
    const me = await mlGet('/users/me', token);
    return isObj(me) && Array.isArray(me.tags) && me.tags.includes('user_product_seller');
  } catch (e) {
    if (e instanceof MercadoLibreRequestError && (e.status === 401 || e.status === 429)) throw e;
    return false;
  }
}

type PictureBody = { id: string } | { source: string };

/**
 * Las fotos de cada publicación, de a una por vez: una foto por link se sube
 * con la primera que la lleva y las demás usan el código que le dio Mercado
 * Libre, así es la misma foto en todas.
 */
function pictureKeeper(body: PictureBody[]) {
  const known = new Map<number, string>();
  body.forEach((p, i) => {
    if ('id' in p) known.set(i, p.id);
  });
  const valid = (list: number[]) => list.filter((i) => i >= 0 && i < body.length);
  return {
    valid,
    of: (list: number[]): PictureBody[] => valid(list).map((i) => (known.has(i) ? { id: known.get(i)! } : body[i])),
    // Anota los códigos que devolvió Mercado Libre; devuelve los de esas fotos, si los sabe.
    learn(list: number[], ids: string[] | null): string[] | null {
      const own = valid(list);
      if (ids && ids.length === own.length) own.forEach((i, k) => known.set(i, ids[k]));
      return own.every((i) => known.has(i)) ? own.map((i) => known.get(i)!) : null;
    },
    all: (): string[] | null => (body.every((_, i) => known.has(i)) ? body.map((_, i) => known.get(i)!) : null),
  };
}

/**
 * Crea una publicación por cada una que se pide, de a una por vez. Con nombre
 * de familia, Mercado Libre agrupa las medidas y arma el título de cada una;
 * sin ese modelo, cada una lleva el título.
 */
async function createMembers(accessToken: string, l: ChannelNewListing, family: boolean): Promise<ChannelCreated> {
  const keeper = pictureKeeper(await picturesBody(accessToken, l.pictures));
  const members: ChannelCreated['members'] = [];
  const warnings: string[] = [];
  for (const m of l.members) {
    const name = m.measure ? `La medida ${m.measure}` : 'La publicación';
    let body: unknown;
    try {
      body = await send('POST', '/items', accessToken, {
        ...(family ? { family_name: l.familyName?.trim() || l.title } : { title: l.title }),
        category_id: l.categoryId,
        price: m.price,
        currency_id: l.currency,
        available_quantity: m.quantity,
        buying_mode: 'buy_it_now',
        listing_type_id: LISTING_TYPE_ID[l.listingType] ?? 'gold_special',
        condition: 'new',
        pictures: keeper.of(m.pictures),
        attributes: [
          ...l.attributes.filter((a) => !m.attributes?.some((x) => x.id === a.id)).map(attributeBody),
          ...(m.attributes ?? []).map(attributeBody),
          ...(m.sku ? [{ id: 'SELLER_SKU', value_name: m.sku }] : []),
          // Las categorías de repuestos no traen un campo de medida: va con su nombre. En una familia que ya
          // está publicada, con el mismo nombre y el mismo formato que sus otras medidas: si no, queda suelta.
          ...(m.measure ? [{ name: l.variantName?.trim() || 'Medida', value_name: m.variantValue?.trim() || m.measure }] : []),
        ],
        ...(l.warranty ? { sale_terms: warrantyTerms(l.warranty) } : {}),
      });
    } catch (e) {
      // Si ya se creó otra, se sigue con las demás y se avisa cuál faltó.
      if (!(e instanceof PublishError) || !members.some(Boolean)) throw e;
      warnings.push(`${name} no se creó: ${e.message}`);
      members.push(null);
      continue;
    }
    const id = isObj(body) && typeof body.id === 'string' ? body.id : null;
    if (!id) {
      if (!members.some(Boolean)) throw new PublishError('Mercado Libre no devolvió el código de la publicación nueva.');
      warnings.push(`${name} no se creó: Mercado Libre no devolvió su código.`);
      members.push(null);
      continue;
    }
    members.push({ externalId: id, url: isObj(body) && typeof body.permalink === 'string' ? body.permalink : null, pictureIds: keeper.learn(m.pictures, pictureIdsOf(body)) });
    if (l.description) {
      try {
        const path = `/items/${encodeURIComponent(id)}/description`;
        await mlSend('POST', path, accessToken, { plain_text: l.description }).catch((e) => {
          throw descriptionRejected('POST', path, e);
        });
      } catch (e) {
        if (!(e instanceof PublishError)) throw e;
        warnings.push(`${name} se creó, pero la descripción no: ${e.message} Queda en el borrador para subirla.`);
      }
    }
  }
  return { members, warnings };
}

/** Un dato de catálogo como lo pide Mercado Libre: un valor por nombre, o la lista si acepta varios. */
function attributeBody(a: ChannelAttributeUpdate) {
  // Para borrar un dato, Mercado Libre lo pide con su valor vacío.
  if (a.remove) return { id: a.id, value_id: null, value_name: null };
  if (!a.multiple) return { id: a.id, value_name: a.value };
  const names = a.value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);
  return { id: a.id, values: names.map((name) => ({ name })) };
}

export const mercadolibrePublisher: ChannelPublisher = {
  listingTypes: [
    { value: 'clasica', label: 'Clásica' },
    { value: 'premium', label: 'Premium, con cuotas sin interés' },
  ],

  async create(accessToken, l) {
    return createMembers(accessToken, l, await separateVariants(accessToken));
  },

  async variantInfo(accessToken, externalId) {
    const info = await readVariantInfo(accessToken, externalId);
    return { familyName: info.familyName, channelProductId: info.userProductId, familyId: info.familyId, attributes: info.attributes };
  },

  async updatePictures(accessToken, externalId, pictures, layout) {
    const id = encodeURIComponent(externalId);
    // Con variantes, las fotos de cada una van en el mismo pedido, y todas las
    // variantes: Mercado Libre borra las que no van.
    const item = await get(`/items/${id}?attributes=variations`, accessToken);
    const variations = isObj(item) ? variationsOf(item) : [];
    const body = await picturesBody(accessToken, pictures);
    const ref = (p: { id: string } | { source: string }) => ('id' in p ? p.id : p.source);
    const everything = body.map((_, i) => i);
    const res = await sendPictures('PUT', `/items/${id}`, accessToken, {
      pictures: body,
      ...(variations.length > 0
        ? {
            variations: variations.map((v) => {
              const own = (variantOf(layout.variants, v)?.pictures ?? layout.general).filter((i) => i >= 0 && i < body.length);
              // Cada variante necesita al menos una foto.
              return { id: v.id, picture_ids: (own.length > 0 ? own : everything).map((i) => ref(body[i])) };
            }),
          }
        : {}),
    });
    return pictureIdsOf(res) ?? (body.every((p) => 'id' in p) ? body.map((p) => (p as { id: string }).id) : null);
  },

  async updateSeparatePictures(accessToken, listings, pictures) {
    const keeper = pictureKeeper(await picturesBody(accessToken, pictures));
    const out: (string[] | null)[] = [];
    for (const l of listings) {
      const res = await sendPictures('PUT', `/items/${encodeURIComponent(l.externalId)}`, accessToken, { pictures: keeper.of(l.pictures) });
      out.push(keeper.learn(l.pictures, pictureIdsOf(res)));
    }
    return out;
  },

  async setStatus(accessToken, externalId, change, opts) {
    await sendStatus('PUT', `/items/${encodeURIComponent(externalId)}`, accessToken, STATUS_BODY[change], opts?.exact);
  },

  async relist(accessToken, externalId, r) {
    const id = encodeURIComponent(externalId);
    // Con variantes, la cantidad va en cada una, todas al mismo precio.
    const item = await get(`/items/${id}?attributes=variations`, accessToken);
    const variations = isObj(item) ? variationsOf(item) : [];
    const res = await sendStatus('POST', `/items/${id}/relist`, accessToken, {
      price: r.price,
      listing_type_id: LISTING_TYPE_ID[r.listingType] ?? 'gold_special',
      ...(variations.length > 0
        ? { variations: variations.map((v) => ({ id: v.id, price: r.price, quantity: variantOf(r.variants, v)?.quantity ?? r.quantity })) }
        : { quantity: r.quantity }),
    });
    const newId = isObj(res) && typeof res.id === 'string' ? res.id : null;
    if (!newId) throw new PublishError('Mercado Libre no devolvió el código de la publicación republicada.');
    return { externalId: newId, url: isObj(res) && typeof res.permalink === 'string' ? res.permalink : null };
  },

  async updatePrice(accessToken, externalId, price) {
    const id = encodeURIComponent(externalId);
    // Con medidas, Mercado Libre pide el precio en cada una.
    const item = await get(`/items/${id}?attributes=variations`, accessToken);
    const variations = isObj(item) ? variationsOf(item) : [];
    const res = await send('PUT', `/items/${id}`, accessToken, variations.length > 0 ? { variations: variations.map((v) => ({ id: v.id, price })) } : { price });
    // Con la automatización de precios prendida, Mercado Libre puede responder bien y dejar el precio que tenía.
    if (priceIgnored(res)) throw new PublishError(PRICE_AUTOMATED);
  },

  async addOption(accessToken, sellerId, o) {
    // En el modelo de producto de usuario, otra condición de venta se suma al producto con su propio pedido.
    // Solo van los campos de la condición de venta: la cantidad, los datos, las fotos, el nombre y la
    // condición (nuevo o usado) son del producto y Mercado Libre rechaza el pedido si llegan.
    const before = await listingsOfProducts(accessToken, sellerId, [o.channelProductId]).catch(() => [] as string[]);
    const tag = o.plan >= 3 ? CAMPAIGN_TAG[o.plan] : o.plan === LOW_INTEREST_PLAN ? LOW_INTEREST_TAG : undefined;
    const body = await send('POST', `/user-products/${encodeURIComponent(o.channelProductId)}/items`, accessToken, {
      price: o.price,
      category_id: o.categoryId,
      currency_id: o.currency,
      buying_mode: 'buy_it_now',
      listing_type_id: o.plan >= 3 ? PREMIUM : CLASSIC,
      // Las cuotas van como etiqueta desde la creación: la cuota promocionada o la campaña de cuotas.
      ...(tag ? { tags: [tag] } : {}),
      ...(o.warranty ? { sale_terms: warrantyTerms(o.warranty) } : {}),
    });
    const itemId = (v: unknown) => (typeof v === 'string' && /^MLA\d+$/.test(v) ? v : null);
    let id = isObj(body) ? (itemId(body.id) ?? itemId(body.item_id)) : null;
    // Si la respuesta no trae el código, es la publicación del producto que antes no estaba. Si aparecieron
    // varias (se crearon dos formas de cobro a la vez), la que tiene esta forma de cobro: nunca la de otra.
    if (!id) {
      const fresh = (await listingsOfProducts(accessToken, sellerId, [o.channelProductId]).catch(() => [] as string[])).filter((x) => !before.includes(x));
      if (fresh.length === 1) id = fresh[0];
      else {
        const same: string[] = [];
        for (const x of fresh) {
          const item = await get(`/items/${encodeURIComponent(x)}?attributes=listing_type_id,tags`, accessToken).catch(() => null);
          if (isObj(item) && installmentsOf(item) === o.plan) same.push(x);
        }
        if (same.length === 1) id = same[0];
        else if (fresh.length > 1) {
          throw new PublishError(`Mercado Libre creó la publicación pero no dijo su código, y aparecieron ${fresh.length} nuevas en el producto (${fresh.join(', ')}): corré reconcile_publications para traerlas antes de crear otra.`);
        }
      }
    }
    if (!id) throw new PublishError('Mercado Libre no devolvió el código de la publicación nueva: revisá el producto en Mercado Libre antes de volver a probar.');
    const warnings: string[] = [];
    if (o.description) {
      const path = `/items/${encodeURIComponent(id)}/description`;
      try {
        await mlSend('POST', path, accessToken, { plain_text: o.description }).catch((e) => {
          throw descriptionRejected('POST', path, e);
        });
      } catch (e) {
        if (!(e instanceof PublishError)) throw e;
        warnings.push(`Se creó, pero la descripción no: ${e.message} Queda en el borrador para subirla.`);
      }
    }
    return { externalId: id, url: isObj(body) && typeof body.permalink === 'string' ? body.permalink : null, pictureIds: null, warnings };
  },

  async setInstallments(accessToken, externalId, plan) {
    if (!isInstallmentPlan(plan)) throw new PublishError('Mercado Libre no ofrece ese plan de cuotas.');
    const id = encodeURIComponent(externalId);
    const item = await get(`/items/${id}?attributes=listing_type_id,tags`, accessToken);
    const current = isObj(item) ? item : {};
    // Las cuotas sin interés son de la Premium; sin cuotas o la cuota promocionada, de la Clásica.
    const type = plan >= 3 ? PREMIUM : CLASSIC;
    const tag = plan >= 3 ? CAMPAIGN_TAG[plan] : plan === LOW_INTEREST_PLAN ? LOW_INTEREST_TAG : undefined;
    const tags = tagsOf(current);
    // Mercado Libre reemplaza la lista entera de etiquetas: van las demás como estaban.
    const next = [...tags.filter((t) => !INSTALLMENT_TAGS.includes(t)), ...(tag ? [tag] : [])];
    try {
      if (current.listing_type_id !== type) await mlSend('POST', `/items/${id}/listing_type`, accessToken, { id: type });
      if (next.length !== tags.length || next.some((t, i) => t !== tags[i])) await mlSend('PUT', `/items/${id}`, accessToken, { tags: next });
    } catch (e) {
      throw rejectedAs('las cuotas', e);
    }
  },

  async setQuantity(accessToken, externalId, lines) {
    if (lines.some((l) => !Number.isInteger(l.quantity) || l.quantity < 0 || l.quantity > MAX_QUANTITY)) {
      throw new PublishError(`La cantidad tiene que ser un número entero de 0 a ${MAX_QUANTITY}.`);
    }
    const id = encodeURIComponent(externalId);
    const item = await get(`/items/${id}?attributes=variations,shipping`, accessToken);
    const current = isObj(item) ? item : {};
    if (inFull(current)) throw new PublishError('La publicación está en Full: la cantidad la maneja Mercado Libre.');
    const variations = variationsOf(current);
    const changed = new PublishError('Las medidas cambiaron en Mercado Libre: volvé a leer la publicación.');
    if (variations.length === 0) {
      if (lines.length !== 1) throw changed;
      await send('PUT', `/items/${id}`, accessToken, { available_quantity: lines[0].quantity });
      return;
    }
    const keys = variations.map((v, i) => quantityKey(v, i));
    if (lines.some((l) => !keys.includes(l.key))) throw changed;
    const wanted = new Map(lines.map((l) => [l.key, l.quantity]));
    // Mercado Libre borra las medidas que no van: van todas, las demás sin cambios.
    await send('PUT', `/items/${id}`, accessToken, {
      variations: variations.map((v, i) => (wanted.has(keys[i]) ? { id: v.id, available_quantity: wanted.get(keys[i]) } : { id: v.id })),
    });
  },

  discountRange: DISCOUNT_RANGE,

  async setDiscount(accessToken, externalId, { pct, listPrice }, now) {
    if (pct !== 0 && !(pct >= DISCOUNT_RANGE.min && pct <= DISCOUNT_RANGE.max)) {
      throw new PublishError(`Mercado Libre acepta descuentos de ${DISCOUNT_RANGE.min} a ${DISCOUNT_RANGE.max} %.`);
    }
    const deal = dealPrice(listPrice, pct);
    if (pct !== 0 && !(deal > 0 && deal < listPrice)) throw new PublishError('Falta el precio publicado para calcular el descuento.');
    // Con el redondeo a pesos puede quedar debajo del mínimo: Mercado Libre lo rechaza (MINIMUM_DISCOUNT_PERCENT). No se manda.
    if (pct !== 0 && (1 - deal / listPrice) * 100 <= DISCOUNT_RANGE.min) {
      throw new PublishError(`No se mandó el descuento: con el precio redondeado no queda en más del ${DISCOUNT_RANGE.min} %, que es lo que pide Mercado Libre.`);
    }
    const id = encodeURIComponent(externalId);
    try {
      // Mercado Libre no deja dos a la vez: el que había se saca antes.
      const replaced = await hasDiscount(id, accessToken);
      if (replaced) await removeDiscount(id, accessToken);
      if (pct === 0) return { until: null };
      const dates = discountDates(externalId, now);
      const post = () =>
        mlSend('POST', `/seller-promotions/items/${id}?app_version=v2`, accessToken, {
          promotion_type: 'PRICE_DISCOUNT',
          deal_price: deal,
          start_date: dates.start,
          finish_date: dates.finish,
        });
      // Recién sacado el anterior, Mercado Libre tarda unos segundos en aceptar otro ("No candidates found"):
      // se espera y se prueba de nuevo. Si sigue sin dejar, no es un rechazo: se reintenta en la próxima corrida.
      const waits = replaced ? [0, 3_000, 6_000] : [0, 3_000];
      for (let i = 0; i < waits.length; i++) {
        if (waits[i] > 0) await new Promise((r) => setTimeout(r, waits[i]));
        try {
          await post();
          return { until: dates.until };
        } catch (e) {
          if (!notReady(e)) throw e;
          if (i === waits.length - 1) throw new PublishError(`Mercado Libre ${DISCOUNT_NOT_READY_TEXT}${replaced ? ': recién se sacó el anterior' : ''}. Se vuelve a intentar solo.`);
        }
      }
      return { until: dates.until };
    } catch (e) {
      if (e instanceof PublishError) throw e;
      if (notCredible(e)) throw new PublishError(await notCredibleMessage(id, accessToken));
      throw rejectedAs('el descuento', e);
    }
  },

  async readPromotions(accessToken, externalId, opts) {
    try {
      return await promotionsOf(encodeURIComponent(externalId), accessToken, opts?.details ?? true);
    } catch (e) {
      // Una llave vencida o "demasiados pedidos" siguen como error de conexión.
      if (e instanceof MercadoLibreRequestError && e.status !== 401 && e.status !== 429) {
        throw new PublishError(`No se pudieron leer las promociones de Mercado Libre (código ${e.status}).`);
      }
      throw e;
    }
  },

  async joinCampaign(accessToken, externalId, ref, price, stock) {
    const campaign = readRef(ref);
    if (!campaign) throw new PublishError('No se reconoce la campaña: volvé a consultar las promociones.');
    // La oferta del día y la relámpago van por su tipo, sin el código de la campaña; la relámpago, con las unidades reservadas.
    const byType = JOIN_BY_TYPE.has(campaign.type);
    if (campaign.type === 'LIGHTNING' && !(stock && stock > 0)) throw new PublishError('Faltan las unidades reservadas para la oferta relámpago.');
    const withPrice = JOIN_WITH_PRICE.has(campaign.type) || byType;
    if (withPrice && !(price !== null && price > 0)) throw new PublishError('Falta el precio para el comprador en la campaña.');
    const id = encodeURIComponent(externalId);
    try {
      const response = await mlSend('POST', `/seller-promotions/items/${id}?app_version=v2`, accessToken, {
        ...(byType ? {} : { promotion_id: campaign.promotion }),
        promotion_type: campaign.type,
        ...(withPrice ? { deal_price: campaignPrice(price!) } : {}),
        ...(campaign.type === 'LIGHTNING' ? { stock } : {}),
        ...(campaign.offer && NEEDS_OFFER.has(campaign.type) ? { offer_id: campaign.offer } : {}),
      });
      // Lo que respondió al aceptar, por si después no la muestra: solo el código, nunca datos de la cuenta.
      console.info(`[ml] campaña ${campaign.type} ${campaign.promotion} en ${externalId}: ${JSON.stringify(response).slice(0, 300)}`);
    } catch (e) {
      if (notCredible(e)) throw new PublishError(`Mercado Libre no acepta ese precio en la campaña porque ${LOW_DISCOUNT_TEXT}. Elegí uno dentro del rango que informa.`);
      console.error(`[ml] campaña ${campaign.type} ${campaign.promotion} en ${externalId} rechazada: ${e instanceof MercadoLibreRequestError ? `${e.status} ${JSON.stringify(e.body).slice(0, 600)}` : e instanceof Error ? e.message : e}`);
      throw rejectedAs('la campaña', e, { raw: true });
    }
  },

  // Solo la campaña tradicional (DEAL): es la única en la que Mercado Libre documenta cambiar el precio de un ítem que
  // ya participa, con PUT. En las co-fondeadas el precio lo pone Mercado Libre y no se edita; la relámpago y la oferta
  // del día no se tocan una vez empezadas.
  canUpdateCampaignPrice(ref) {
    return readRef(ref)?.type === 'DEAL';
  },

  async updateCampaignPrice(accessToken, externalId, ref, price) {
    const campaign = readRef(ref);
    if (!campaign) throw new PublishError('No se reconoce la campaña: volvé a consultar las promociones.');
    if (campaign.type !== 'DEAL') throw new PublishError('En este tipo de campaña Mercado Libre no deja cambiar el precio de una publicación que ya participa.');
    if (!(price > 0)) throw new PublishError('Falta el precio para el comprador en la campaña.');
    try {
      await mlSend('PUT', `/seller-promotions/items/${encodeURIComponent(externalId)}?app_version=v2`, accessToken, {
        deal_price: campaignPrice(price),
        promotion_id: campaign.promotion,
        promotion_type: campaign.type,
      });
    } catch (e) {
      if (notCredible(e)) throw new PublishError(`Mercado Libre no acepta ese precio en la campaña porque ${LOW_DISCOUNT_TEXT}.`);
      console.error(`[ml] cambio de precio en la campaña ${campaign.promotion} de ${externalId} rechazado: ${e instanceof MercadoLibreRequestError ? `${e.status} ${JSON.stringify(e.body).slice(0, 600)}` : e instanceof Error ? e.message : e}`);
      throw rejectedAs('el cambio de precio en la campaña', e, { raw: true });
    }
  },

  async leaveCampaign(accessToken, externalId, ref) {
    const campaign = readRef(ref);
    if (!campaign) throw new PublishError('No se reconoce la campaña: volvé a consultar las promociones.');
    const query = new URLSearchParams({
      promotion_type: campaign.type,
      ...(JOIN_BY_TYPE.has(campaign.type) ? {} : { promotion_id: campaign.promotion }),
      ...(campaign.offer && NEEDS_OFFER.has(campaign.type) ? { offer_id: campaign.offer } : {}),
      app_version: 'v2',
    });
    try {
      await mlSend('DELETE', `/seller-promotions/items/${encodeURIComponent(externalId)}?${query}`, accessToken);
    } catch (e) {
      // Ya no estaba: no hay nada que sacar.
      if (e instanceof MercadoLibreRequestError && (e.status === 404 || /no offers? found/i.test(detailOf(e.body) ?? ''))) return;
      throw rejectedAs('la salida de la campaña', e);
    }
  },

  async setWarranty(accessToken, externalId, warranty) {
    const id = encodeURIComponent(externalId);
    // Los demás términos de venta, como los días de disponibilidad, van como estaban: así no se pierden.
    const item = await get(`/items/${id}?attributes=sale_terms`, accessToken);
    try {
      await mlSend('PUT', `/items/${id}`, accessToken, { sale_terms: withWarranty(isObj(item) ? item.sale_terms : [], warranty) });
    } catch (e) {
      throw rejectedAs('la garantía', e);
    }
  },

  async setSku(accessToken, externalId, sku) {
    // El SKU del vendedor es un dato más de la publicación: se cambia solo ese.
    await send('PUT', `/items/${encodeURIComponent(externalId)}`, accessToken, { attributes: [{ id: 'SELLER_SKU', value_name: sku }] });
  },

  async updateAttributes(accessToken, externalId, attributes) {
    // Mercado Libre cambia los que llegan y deja los demás como están.
    await send('PUT', `/items/${encodeURIComponent(externalId)}`, accessToken, { attributes: attributes.map(attributeBody) });
  },

  async update(accessToken, externalId, field, value, opts) {
    const id = encodeURIComponent(externalId);
    if (field === 'title') {
      // En una familia el título lo arma Mercado Libre con el nombre de la familia y la medida: se cambia el nombre.
      try {
        // El nombre de la familia tiene su propia dirección: dentro de los datos de la publicación Mercado Libre no lo acepta.
        if (opts?.family) await send('PUT', `/items/${id}/family_name`, accessToken, { family_name: value });
        else await send('PUT', `/items/${id}`, accessToken, { title: value });
      } catch (e) {
        // Qué se mandó, para entender el rechazo.
        if (e instanceof PublishError) throw new PublishError(`${e.message} Se mandó como ${opts?.family ? 'nombre de familia (family_name)' : 'título (title)'}.`);
        throw e;
      }
      return;
    }
    // La descripción: se reemplaza; si la publicación no tenía, se crea.
    const put = `/items/${id}/description?api_version=2`;
    try {
      await mlSend('PUT', put, accessToken, { plain_text: value });
    } catch (e) {
      if (!(e instanceof MercadoLibreRequestError) || e.status !== 404) throw descriptionRejected('PUT', put, e, await statusNow(e, id, accessToken));
      const post = `/items/${id}/description`;
      try {
        await mlSend('POST', post, accessToken, { plain_text: value });
      } catch (e2) {
        throw descriptionRejected('POST', post, e2, `Antes, PUT ${put} respondió 404.`);
      }
    }
  },
};
