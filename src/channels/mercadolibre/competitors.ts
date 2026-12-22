import { ResearchError } from '../research-types';
import { mlGet, readItems, BULK_MAX, MercadoLibreRequestError } from './http';
import { ANTI_ROBOT, get, listingPageUrl, parseListingPage } from './research';
import { itemPageUrl } from './urls';

// La competencia leída por la API de Mercado Libre con la llave de la cuenta: la búsqueda
// del sitio, el detalle de cada publicación y sus preguntas. Solo lee. La búsqueda por la
// API no trae las publicidades: son de la página web.

const str = (v: unknown): string | null => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

export type FoundListing = {
  code: string;
  title: string | null;
  link: string | null;
  sellerId: string | null;
  seller: string | null;
  price: number | null;
  // El precio antes del descuento. Null si no tiene descuento.
  priceBefore: number | null;
  // Cuotas sin interés: cuántas. Null si no ofrece.
  installments: number | null;
  freeShipping: boolean | null;
  sold: number | null;
  attributes: { id: string; name: string; value: string }[];
};

function attributesOf(raw: unknown): FoundListing['attributes'] {
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((a) => {
    const x = obj(a);
    const id = str(x?.id);
    const value = str(x?.value_name) ?? (Array.isArray(x?.values) ? str(obj(x!.values[0])?.name) : null);
    return id && value ? [{ id, name: str(x?.name) ?? id, value }] : [];
  });
}

/** Una publicación como viene en la búsqueda o en su detalle: los dos traen casi lo mismo. */
export function parseListing(raw: unknown): FoundListing | null {
  const x = obj(raw);
  const code = str(x?.id);
  if (!x || !code) return null;
  const seller = obj(x.seller);
  const installments = obj(x.installments);
  const price = num(x.price);
  const before = num(x.original_price);
  return {
    code,
    title: str(x.title),
    link: str(x.permalink),
    sellerId: str(seller?.id) ?? str(x.seller_id),
    seller: str(seller?.nickname),
    price,
    priceBefore: before !== null && price !== null && before > price ? before : null,
    installments: installments && num(installments.rate) === 0 && (num(installments.quantity) ?? 0) > 1 ? num(installments.quantity) : null,
    freeShipping: typeof obj(x.shipping)?.free_shipping === 'boolean' ? (obj(x.shipping)!.free_shipping as boolean) : null,
    sold: num(x.sold_quantity),
    attributes: attributesOf(x.attributes),
  };
}

export function parseSearch(body: unknown): FoundListing[] {
  const results = obj(body)?.results;
  return Array.isArray(results) ? results.flatMap((r) => parseListing(r) ?? []) : [];
}

/** La búsqueda del sitio, en el orden de Mercado Libre. */
export async function searchListings(accessToken: string, args: { text: string; category?: string | null; limit: number }): Promise<FoundListing[]> {
  const params = new URLSearchParams({ q: args.text, limit: String(Math.min(50, Math.max(1, args.limit))) });
  if (args.category) params.set('category', args.category);
  return parseSearch(await mlGet(`/sites/MLA/search?${params.toString()}`, accessToken));
}

const DETAIL_FIELDS = ['id', 'title', 'permalink', 'seller_id', 'price', 'original_price', 'sold_quantity', 'shipping', 'attributes'];

/** El detalle de unas publicaciones, de a 20: sus atributos completos y lo vendido. */
export async function listingDetails(accessToken: string, codes: string[]): Promise<Map<string, FoundListing>> {
  const out = new Map<string, FoundListing>();
  for (let i = 0; i < codes.length; i += BULK_MAX) {
    for (const item of await readItems(accessToken, codes.slice(i, i + BULK_MAX), DETAIL_FIELDS, { allAttributes: true })) {
      const parsed = parseListing(item);
      if (parsed) out.set(parsed.code, parsed);
    }
  }
  return out;
}

export type ListingQuestion = { text: string; askedAt: string | null; answer: string | null; answeredAt: string | null };

export function parseListingQuestions(body: unknown): ListingQuestion[] {
  const list = obj(body)?.questions;
  if (!Array.isArray(list)) return [];
  return list.flatMap((q) => {
    const x = obj(q);
    const text = str(x?.text);
    if (!x || !text) return [];
    const answer = obj(x.answer);
    return [{ text, askedAt: str(x.date_created), answer: str(answer?.text), answeredAt: str(answer?.date_created) }];
  });
}

/** Las últimas preguntas de una publicación, con su respuesta. */
export async function listingQuestions(accessToken: string, code: string, limit = 10): Promise<ListingQuestion[]> {
  const params = new URLSearchParams({ item: code, api_version: '4', limit: String(limit), sort_fields: 'date_created', sort_types: 'DESC' });
  return parseListingQuestions(await mlGet(`/questions/search?${params.toString()}`, accessToken));
}

// ───────────────────────────── Por las páginas públicas ─────────────────────────────
//
// La búsqueda de la API ya no se puede usar con la llave de una cuenta. Los resultados
// se leen de la página pública de resultados, que marca las publicidades. El detalle y
// las preguntas van primero por la API y, si no deja, por la página de la publicación.


export class BlockedError extends Error {}

/** Qué página respondió, en pocas palabras, para saber si es un bloqueo o una página que la app no reconoce. */
function pageSign(html: string): string {
  const title = /<title[^>]*>([\s\S]{0,120}?)<\/title>/i.exec(html)?.[1]?.replace(/\s+/g, ' ').trim() ?? 'sin título';
  const why = ANTI_ROBOT.exec(html)?.[0] ?? null;
  return `Respondió una página de ${html.length.toLocaleString('es-AR')} caracteres, titulada «${title}»${why ? `, con la marca «${why}»` : ''}, con ${(html.match(/MLA-?\d{8,}/g) ?? []).length} códigos de publicación.`;
}

export const itemLink = (code: string) => `${itemPageUrl()}/MLA-${code.replace(/^MLA-?/i, '')}`;

const unescape = (s: string) =>
  s
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    .replace(/\\"/g, '"')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

export type ListedResult = { code: string; title: string | null; link: string; price: number | null; sponsored: boolean };

/** Los resultados de la página pública, en orden, sin las publicidades. ads: cuántas se saltearon. */
export async function searchPublicListing(text: string): Promise<{ results: ListedResult[]; ads: number }> {
  let html: string;
  try {
    html = await (await get(listingPageUrl(text, 1), 'text/html')).text();
  } catch (e) {
    if (e instanceof ResearchError && e.blocked) throw new BlockedError(`Mercado Libre no dejó leer la página de resultados (${e.message.replace(/^Mercado Libre /, '').replace(/\.$/, '')}).`);
    throw e;
  }
  return listedFromHtml(html);
}

/** La dirección de la página pública de resultados de una búsqueda, y la de las preguntas de una publicación. */
export const searchLink = (text: string) => listingPageUrl(text, 1);
export const questionsLink = (code: string) => `${itemPageUrl()}/noindex/questions/${code.replace('-', '')}`;

/** Si el HTML es la página anti robots de Mercado Libre, y qué página es, para decirlo. */
export const robotPage = (html: string): string | null => (ANTI_ROBOT.test(html) ? pageSign(html) : null);

/** Los resultados que trae el HTML de la página pública de resultados, en orden, sin las publicidades. */
export function listedFromHtml(html: string): { results: ListedResult[]; ads: number } {
  const { results, blocked } = parseListingPage(html);
  if (blocked || (results.length === 0 && ANTI_ROBOT.test(html))) throw new BlockedError(`Mercado Libre mostró su página anti robots en vez de los resultados. ${pageSign(html)}`);
  const organic = results.filter((r) => r.sponsored !== true);
  return {
    ads: results.length - organic.length,
    results: organic.map((r) => {
      // El precio que muestra la tarjeta, si la página lo trae cerca del código.
      const at = html.indexOf(`"id":"${r.code}"`);
      const near = at >= 0 ? html.slice(at, at + 6000) : '';
      const price = /"current_price":\{[^{}]*?"value":([\d.]+)/.exec(near)?.[1] ?? /"price":\{[^{}]*?"value":([\d.]+)/.exec(near)?.[1];
      return { code: r.code, title: r.title || null, link: itemLink(r.code), price: price ? Number(price) : null, sponsored: false };
    }),
  };
}

/** Lo que se pudo leer de la página pública de una publicación, y qué se encontró en ella, para saber por qué falta algo. */
export function parseItemPage(html: string, code: string): { listing: FoundListing; found: string[] } {
  const found: string[] = [];
  const attributes: FoundListing['attributes'] = [];
  const add = (id: string, name: string, value: string | null | undefined) => {
    const v = value ? unescape(value) : '';
    if (v && !attributes.some((a) => a.id === id)) attributes.push({ id, name, value: v });
  };
  // Los datos estructurados que la página publica para los buscadores.
  let ld: Record<string, unknown> | null = null;
  for (const m of html.matchAll(/<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/g)) {
    try {
      const parsed: unknown = JSON.parse(m[1]);
      const list = Array.isArray(parsed) ? parsed : [parsed];
      const product = list.map(obj).find((x) => x && String(x['@type']).toLowerCase() === 'product');
      if (product) ld = product;
    } catch {
      // Un bloque que no se entiende no frena la lectura.
    }
  }
  const offers = obj(Array.isArray(ld?.offers) ? (ld!.offers as unknown[])[0] : ld?.offers);
  if (ld) found.push('datos estructurados');
  const brand = obj(ld?.brand);
  add('BRAND', 'Marca', str(brand?.name) ?? str(ld?.brand));
  add('PART_NUMBER', 'Número de pieza', str(ld?.mpn));
  // La tabla de características: el nombre en una celda y el valor en la siguiente, o como pares en el JSON de la página.
  const row = (label: RegExp) => {
    const cell = new RegExp(`>\\s*(?:${label.source})\\s*<\\/th>\\s*<td[^>]*>([\\s\\S]{1,300}?)<\\/td>`, 'i').exec(html)?.[1];
    if (cell) return cell;
    return new RegExp(`"(?:id|label|name|text)":"(?:${label.source})"[^{}]{0,200}?"(?:text|value_name|value)":"((?:[^"\\\\]|\\\\.){1,200})"`, 'i').exec(html)?.[1] ?? null;
  };
  const rows: [string, string, RegExp][] = [
    ['BRAND', 'Marca', /Marca/],
    ['PART_NUMBER', 'Número de pieza', /N[uú]mero de pieza/],
    ['OEM', 'Código OEM', /C[oó]digo OEM|OEM/],
    ['ORIGIN', 'Origen', /Origen/],
    ['HEAD_BOLTS_INCLUDED', 'Tornillos de tapa incluidos', /(?:Incluye )?tornillos de tapa(?: incluidos)?/],
  ];
  let fromTable = 0;
  for (const [id, name, label] of rows) {
    const before = attributes.length;
    add(id, name, row(label));
    if (attributes.length > before) fromTable++;
  }
  if (fromTable > 0) found.push('características');
  const sold = /\+?\s*([\d.]+)\s*(mil\s+)?vendidos?/i.exec(html);
  const seller = /"seller_name":"((?:[^"\\]|\\.)+)"/.exec(html)?.[1] ?? /Vendido por\s*(?:<[^>]+>\s*)*([^<]{2,80})</i.exec(html)?.[1] ?? /"nickname":"((?:[^"\\]|\\.)+)"/.exec(html)?.[1];
  if (seller) found.push('vendedor');
  if (sold) found.push('vendidos');
  const price = num(offers?.price) ?? (str(offers?.price) ? Number(str(offers?.price)) : null);
  if (price !== null && Number.isFinite(price)) found.push('precio');
  const before = /"original_price":([\d.]+)/.exec(html)?.[1] ?? /"previous_price":\{[^{}]*?"value":([\d.]+)/.exec(html)?.[1];
  const installments = /(\d{1,2})\s*cuotas?\s*(?:de\s*\$?\s*[\d.,]+\s*)?sin inter[eé]s/i.exec(unescape(html.slice(0, 400_000)));
  const title = str(ld?.name) ?? /<meta[^>]*property="og:title"[^>]*content="([^"]+)"/i.exec(html)?.[1] ?? null;
  return {
    found,
    listing: {
      code,
      title: title ? unescape(title) : null,
      link: itemLink(code),
      sellerId: /"seller_id":"?(\d+)/.exec(html)?.[1] ?? null,
      seller: seller ? unescape(seller) : null,
      price: price !== null && Number.isFinite(price) ? price : null,
      priceBefore: before && price !== null && Number(before) > price ? Number(before) : null,
      installments: installments ? Number(installments[1]) : null,
      freeShipping: /env[ií]o gratis/i.test(html) ? true : null,
      sold: sold ? Math.round(Number(sold[1].replace(/\./g, '')) * (sold[2] ? 1000 : 1)) : null,
      attributes,
    },
  };
}

/** El detalle de una publicación leído de su página pública. */
export async function itemFromPage(code: string): Promise<{ listing: FoundListing; found: string[] }> {
  let html: string;
  try {
    html = await (await get(itemLink(code), 'text/html')).text();
  } catch (e) {
    if (e instanceof ResearchError && e.blocked) throw new BlockedError(`Mercado Libre no dejó leer la página de la publicación (${e.message.replace(/^Mercado Libre /, '').replace(/\.$/, '')}).`);
    throw e;
  }
  const parsed = parseItemPage(html, code);
  if (parsed.found.length === 0 && ANTI_ROBOT.test(html)) throw new BlockedError(`Mercado Libre mostró su página anti robots en vez de la publicación. ${pageSign(html)}`);
  return parsed;
}

/** Las preguntas que muestra la página pública de preguntas de una publicación. */
export function parseQuestionsPage(html: string): ListingQuestion[] {
  const out: ListingQuestion[] = [];
  // Como datos de la página: la pregunta y, si tiene, su respuesta.
  for (const m of html.matchAll(/"question":\{[^{}]*?"text":"((?:[^"\\]|\\.)+)"[\s\S]{0,600}?(?:"answer":\{[^{}]*?"text":"((?:[^"\\]|\\.)+)"|"answer":null)/g)) {
    out.push({ text: unescape(m[1]), askedAt: null, answer: m[2] ? unescape(m[2]) : null, answeredAt: null });
    if (out.length >= 10) return out;
  }
  if (out.length > 0) return out;
  // Como texto de la página.
  for (const m of html.matchAll(/class="[^"]*questions__item--question[^"]*"[^>]*>([\s\S]{1,600}?)<\/(?:span|p|div)>[\s\S]{0,1500}?(?:class="[^"]*questions__item--answer[^"]*"[^>]*>([\s\S]{1,1200}?)<\/(?:span|p|div)>)?/g)) {
    const text = unescape(m[1]);
    if (text) out.push({ text, askedAt: null, answer: m[2] ? unescape(m[2]) || null : null, answeredAt: null });
    if (out.length >= 10) break;
  }
  return out;
}

export async function questionsFromPage(code: string): Promise<ListingQuestion[]> {
  let html: string;
  try {
    html = await (await get(`${itemPageUrl()}/noindex/questions/${code.replace('-', '')}`, 'text/html')).text();
  } catch (e) {
    if (e instanceof ResearchError && e.blocked) throw new BlockedError(`Mercado Libre no dejó leer la página de preguntas (${e.message.replace(/^Mercado Libre /, '').replace(/\.$/, '')}).`);
    throw e;
  }
  const list = parseQuestionsPage(html);
  if (list.length === 0 && ANTI_ROBOT.test(html)) throw new BlockedError('Mercado Libre mostró su página anti robots en vez de las preguntas.');
  return list;
}

/** Si la API no deja leer eso con la llave de la cuenta. */
export const apiRefused = (e: unknown) => e instanceof MercadoLibreRequestError && (e.status === 403 || e.status === 401 || e.status === 404);
