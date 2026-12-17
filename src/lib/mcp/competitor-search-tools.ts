import { z } from 'zod';
import { ConnectError } from '@/channels/connect';
import { listingDetails, listingQuestions, searchListings, type FoundListing, type ListingQuestion } from '@/channels/mercadolibre/competitors';
import { MercadoLibreRequestError } from '@/channels/mercadolibre/http';
import { normalizeText } from '@/domain/catalog-data';
import { withAccessToken } from '@/lib/connections';
import { McpToolError, accountArg, defineTool, findPublications, resolveAccount } from './tool';

// Buscar la competencia de varios productos por la API de Mercado Libre, con la llave de la
// cuenta y sin navegar páginas. Solo lee: lo que se elige se carga después con
// save_competitors o save_information_batch.

const MAX_SEARCHES = 25;
// La respuesta no pasa de esto: si se pasa, se cortan las preguntas.
const MAX_CHARS = 30_000;
// Cuánto dura una vuelta, y las pausas entre pedidos para no cargar al canal.
const TOTAL_MS = 45_000;
export const competitorPace = { betweenCallsMs: 250, sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)) };

const asBoolean = (v: unknown) => (v === 'true' ? true : v === 'false' ? false : v);
const asList = (v: unknown) => {
  if (typeof v !== 'string') return v;
  try {
    const parsed: unknown = JSON.parse(v);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) && Array.isArray((parsed as { busquedas?: unknown }).busquedas) ? (parsed as { busquedas: unknown }).busquedas : parsed;
  } catch {
    return v;
  }
};

/** Un número de pieza o una marca para comparar: sin mayúsculas, acentos, espacios ni signos. */
const plain = (s: string | null | undefined) => normalizeText(s ?? '').replace(/[^a-z0-9]/g, '');

const attr = (l: FoundListing, ...ids: string[]) => l.attributes.find((a) => ids.includes(a.id))?.value ?? null;
const attrByName = (l: FoundListing, pattern: RegExp) => l.attributes.find((a) => pattern.test(normalizeText(a.name)))?.value ?? null;

/** Lo que dice Mercado Libre cuando no deja, para mostrar. */
function reason(e: unknown): string {
  if (e instanceof MercadoLibreRequestError && e.status === 403) return 'Mercado Libre no deja leer esto por la API con la cuenta conectada (código 403).';
  if (e instanceof ConnectError) return e.message;
  if (e instanceof Error && e.name !== 'Error') return e.message;
  console.error('[mcp] search_channel_competitors', e);
  return 'Falló por un error de la app.';
}

const searchInput = z.object({
  publicacion: z.string().min(1).describe('Una publicación del producto: su id en la app o su código en el canal.'),
  texto: z.string().max(200).optional().describe('Qué buscar. Sin mandar, se arma con el tipo, la marca y el número de pieza de la ficha.'),
  marca: z.string().max(100).optional().describe('Solo resultados de esa marca, por ejemplo "Sabó". Se compara con la marca que dice la publicación del competidor.'),
  numero_de_pieza: z.string().max(100).optional().describe('Solo resultados con ese número de pieza.'),
  categoria: z.string().max(40).optional().describe('El código de una categoría del canal, por ejemplo MLA47093.'),
});

const tool = defineTool({
  name: 'search_channel_competitors',
  section: ['pipeline', 'productos'],
  title: 'Buscar la competencia de varios productos en el canal',
  description:
    'Busca la competencia de hasta 25 productos en Mercado Libre por la API, con la llave de la cuenta y sin navegar las páginas. Cada búsqueda lleva una publicación del producto y, si se quiere, texto, marca, numero_de_pieza y categoria. Sin texto se arma con el tipo, la marca y el número de pieza de la ficha; con numero_de_pieza, se suma al texto. marca y numero_de_pieza dejan solo los resultados que coinciden con lo que dice la publicación del competidor en sus datos de catálogo, así no se mezclan otros motores ni otras marcas; los que no lo dicen quedan afuera y se cuentan en descartados. De cada resultado, en corto: titulo, link, vendedor, precio, precio_antes_del_descuento, cuotas_sin_interes, envio_gratis, vendidos, y de sus datos: marca, numero_de_pieza, codigo_oem, origen y tornillos_de_tapa_incluidos. coincide_marca y coincide_numero_de_pieza dicen si son los de la ficha (null si el competidor no lo dice). Nunca trae las publicaciones de la tienda propia; las publicidades no vienen por la API. con_preguntas suma las últimas 10 preguntas de cada resultado, con su respuesta y fecha. No guarda nada: lo que se elige se carga con save_competitors o save_information_batch. Hace pausas entre pedidos y reintenta con espera si Mercado Libre pide esperar. Si una búsqueda falla, trae su motivo y sigue con las demás. Si no llega a todas en una vuelta, devuelve quedan con las publicaciones que faltan. La respuesta no pasa de unos 30.000 caracteres: si se pasa, corta las preguntas y lo avisa.',
  input: z.object({
    cuenta: accountArg,
    busquedas: z.preprocess(asList, z.array(searchInput).min(1).max(MAX_SEARCHES)),
    por_busqueda: z.coerce.number().int().min(1).max(20).default(10).describe('Cuántos resultados por búsqueda.'),
    con_preguntas: z.preprocess(asBoolean, z.boolean().default(false)).describe('Trae las últimas 10 preguntas de cada resultado.'),
  }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const started = Date.now();
    const found = await findPublications(ctx.db, account.id, args.busquedas.map((b) => b.publicacion));
    const pubs = new Map(
      (
        await ctx.db.publication.findMany({
          where: { id: { in: found.ids } },
          select: { id: true, externalId: true, storeId: true, product: { select: { productType: true, brand: true, partNumber: true } }, store: { select: { externalSellerId: true, name: true, connection: { select: { externalUserId: true, status: true } } } } },
        })
      ).map((p) => [p.id, p]),
    );
    const rows: Record<string, unknown>[] = [];
    const left: string[] = [];
    let calls = 0;
    const paced = async <T>(run: () => Promise<T>): Promise<T> => {
      if (calls++ > 0) await competitorPace.sleep(competitorPace.betweenCallsMs);
      return run();
    };
    for (const b of args.busquedas) {
      const ref = b.publicacion.trim();
      const pub = pubs.get(found.byRef.get(ref) ?? '');
      if (!pub) {
        rows.push({ publicacion: ref, error: found.missing.find((m) => m.publicacion === ref)?.motivo ?? 'No hay una publicación con ese id o ese código en la cuenta.' });
        continue;
      }
      if (rows.length > 0 && Date.now() - started > TOTAL_MS) {
        left.push(ref);
        continue;
      }
      const base = { publicacion: pub.externalId ?? pub.id, ficha: { tipo: pub.product.productType, marca: pub.product.brand, numero_de_pieza: pub.product.partNumber } };
      if (!pub.store.connection || pub.store.connection.status !== 'ACTIVE') {
        rows.push({ ...base, error: `La tienda ${pub.store.name} no está conectada al canal: se conecta en Ajustes, Conexión.` });
        continue;
      }
      const part = b.numero_de_pieza?.trim() || null;
      const brand = b.marca?.trim() || null;
      const typed = b.texto?.trim();
      const text = [typed || [pub.product.productType, brand ?? pub.product.brand, part ? null : pub.product.partNumber].filter(Boolean).join(' '), part && !plain(typed).includes(plain(part)) ? part : null].filter(Boolean).join(' ').trim();
      if (!text) {
        rows.push({ ...base, error: 'No hay qué buscar: la ficha no tiene tipo, marca ni número de pieza. Mandá texto.' });
        continue;
      }
      const own = new Set([pub.store.externalSellerId, pub.store.connection.externalUserId].filter((x): x is string => Boolean(x)));
      try {
        const out = await withAccessToken(ctx.db, pub.storeId, async (token) => {
          const all = await paced(() => searchListings(token, { text, category: b.categoria?.trim() || null, limit: 50 }));
          const others = all.filter((l) => !l.sellerId || !own.has(l.sellerId));
          // El detalle de los primeros: en la búsqueda vienen pocos datos de catálogo.
          const head = others.slice(0, Math.max(args.por_busqueda * 2, 20));
          let details = new Map<string, FoundListing>();
          let detailProblem: string | null = null;
          try {
            if (head.length > 0) details = await paced(() => listingDetails(token, head.map((l) => l.code)));
          } catch (e) {
            detailProblem = reason(e);
          }
          const merged = head.map((l) => {
            const d = details.get(l.code);
            return d ? { ...l, sold: d.sold ?? l.sold, freeShipping: l.freeShipping ?? d.freeShipping, attributes: d.attributes.length >= l.attributes.length ? d.attributes : l.attributes } : l;
          });
          const facts = merged.map((l) => {
            const theirBrand = attr(l, 'BRAND');
            const theirPart = attr(l, 'PART_NUMBER', 'MPN');
            const same = (theirs: string | null, ours: string | null | undefined) => (theirs && ours ? plain(theirs) === plain(ours) : null);
            return { l, theirBrand, theirPart, brandOk: same(theirBrand, pub.product.brand), partOk: same(theirPart, pub.product.partNumber), brandWanted: brand ? same(theirBrand, brand) : true, partWanted: part ? same(theirPart, part) : true };
          });
          const kept = facts.filter((f) => f.brandWanted === true && f.partWanted === true).slice(0, args.por_busqueda);
          const questions = new Map<string, ListingQuestion[] | string>();
          if (args.con_preguntas) {
            for (const f of kept) {
              if (Date.now() - started > TOTAL_MS) {
                questions.set(f.l.code, 'No se llegó a leer en esta vuelta.');
                continue;
              }
              try {
                questions.set(f.l.code, await paced(() => listingQuestions(token, f.l.code)));
              } catch (e) {
                questions.set(f.l.code, reason(e));
              }
            }
          }
          return { total: all.length, own: all.length - others.length, dropped: facts.length - facts.filter((f) => f.brandWanted === true && f.partWanted === true).length, kept, questions, detailProblem };
        });
        rows.push({
          ...base,
          se_busco: text,
          ...(brand || part ? { filtros: { ...(brand ? { marca: brand } : {}), ...(part ? { numero_de_pieza: part } : {}) }, descartados_por_no_coincidir: out.dropped } : {}),
          encontrados_en_el_canal: out.total,
          ...(out.own > 0 ? { de_la_tienda_propia_que_se_sacaron: out.own } : {}),
          ...(out.detailProblem ? { aviso: `No se pudo leer el detalle de las publicaciones, así que faltan datos de catálogo y vendidos: ${out.detailProblem}` } : {}),
          resultados: out.kept.map(({ l, theirBrand, theirPart, brandOk, partOk }) => {
            const q = out.questions.get(l.code);
            return {
              titulo: l.title,
              link: l.link,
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
              tornillos_de_tapa_incluidos: attrByName(l, /tornillos? de tapa/),
              coincide_marca: brandOk,
              coincide_numero_de_pieza: partOk,
              ...(q === undefined ? {} : typeof q === 'string' ? { preguntas_no_leidas: q } : { preguntas: q.map((x) => ({ fecha: x.askedAt?.slice(0, 10) ?? null, pregunta: x.text, respuesta: x.answer, respondida: x.answeredAt?.slice(0, 10) ?? null })) }),
            };
          }),
        });
      } catch (e) {
        if (e instanceof McpToolError) throw e;
        rows.push({ ...base, se_busco: text, error: reason(e) });
      }
    }
    const result: Record<string, unknown> = {
      cuenta: account.slug,
      busquedas: rows,
      ...(left.length > 0 ? { quedan: left, aviso: 'No entraron todas en esta vuelta: volvé a llamar con las búsquedas de quedan.' } : {}),
      siguiente: 'No se guardó nada. Lo que elijas se carga con save_competitors o save_information_batch.',
    };
    // Si se pasa del largo, se cortan las preguntas, de la última búsqueda a la primera.
    let cut = 0;
    for (let i = rows.length - 1; i >= 0 && JSON.stringify(result).length > MAX_CHARS; i--) {
      for (const r of (rows[i].resultados as Record<string, unknown>[] | undefined) ?? []) {
        if (r.preguntas) {
          delete r.preguntas;
          cut++;
        }
      }
    }
    if (cut > 0) result.preguntas_cortadas = `La respuesta era muy larga: se sacaron las preguntas de ${cut} resultados. Para verlas, pedí menos búsquedas o menos resultados por búsqueda.`;
    return result;
  },
});

export const COMPETITOR_SEARCH_TOOLS = [tool];
