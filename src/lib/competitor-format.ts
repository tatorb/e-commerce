import type { FoundListing, ListingQuestion } from '@/channels/mercadolibre/competitors';
import { normalizeText } from '@/domain/catalog-data';

// Cómo se muestra cada publicación de la competencia: lo mismo si la leyó el servidor de la app
// (search_channel_competitors) o la extensión de Chrome desde el navegador de la persona.

/** Un número de pieza o una marca para comparar: sin mayúsculas, acentos, espacios ni signos. */
export const plain = (s: string | null | undefined) => normalizeText(s ?? '').replace(/[^a-z0-9]/g, '');

export const attr = (l: FoundListing, ...ids: string[]) => l.attributes.find((a) => ids.includes(a.id))?.value ?? null;
export const attrByName = (l: FoundListing, pattern: RegExp) => l.attributes.find((a) => pattern.test(normalizeText(a.name)))?.value ?? null;

/** Si lo de ellos es lo mismo que lo nuestro. Null: falta alguno de los dos. */
export const sameValue = (theirs: string | null, ours: string | null | undefined) => (theirs && ours ? plain(theirs) === plain(ours) : null);

export type CompetitorFact = { l: FoundListing; from: 'api' | 'pagina' | 'navegador'; read: boolean; theirBrand: string | null; theirPart: string | null; brandOk: boolean | null; partOk: boolean | null };

/** Las preguntas leídas, o por qué no se leyeron. Undefined: no se pidieron. */
export type CompetitorQuestions = { list: ListingQuestion[]; from: 'api' | 'pagina' | 'navegador' } | string | undefined;

export function competitorOut({ l, from, read, theirBrand, theirPart, brandOk, partOk }: CompetitorFact, q: CompetitorQuestions) {
  return {
    titulo: l.title,
    link: l.link,
    de_donde: from,
    ...(read ? {} : { detalle_no_leido: true }),
    vendedor: l.seller ?? l.sellerId,
    precio: l.price,
    precio_antes_del_descuento: l.priceBefore,
    cuotas_sin_interes: l.installments,
    envio_gratis: l.freeShipping,
    vendidos: l.sold,
    marca: theirBrand,
    numero_de_pieza: theirPart,
    codigo_oem: attr(l, 'OEM'),
    origen: attr(l, 'ORIGIN'),
    tornillos_de_tapa_incluidos: attr(l, 'HEAD_BOLTS_INCLUDED') ?? attrByName(l, /tornillos? de tapa/),
    coincide_marca: brandOk,
    coincide_numero_de_pieza: partOk,
    ...(q === undefined ? {} : typeof q === 'string' ? { preguntas_no_leidas: q } : { preguntas_de_donde: q.from, preguntas: q.list.map((x) => ({ fecha: x.askedAt?.slice(0, 10) ?? null, pregunta: x.text, respuesta: x.answer, respondida: x.answeredAt?.slice(0, 10) ?? null })) }),
  };
}
