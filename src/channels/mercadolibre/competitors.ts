import { mlGet, readItems, BULK_MAX } from './http';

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
