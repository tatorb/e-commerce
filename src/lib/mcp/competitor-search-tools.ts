import { z } from 'zod';
import { ConnectError } from '@/channels/connect';
import { apiRefused, BlockedError, itemFromPage, listingDetails, listingQuestions, questionsFromPage, searchPublicListing, type FoundListing, type ListingQuestion } from '@/channels/mercadolibre/competitors';
import { ResearchError } from '@/channels/research-types';
import { MercadoLibreRequestError } from '@/channels/mercadolibre/http';
import { attr, competitorOut, plain } from '@/lib/competitor-format';
import { cleanQuestions, competitorReadStatus, CompetitorReadError, createCompetitorRead, savedReadPageExcerpt, savedReadPages, SERVER_MAX_TRIES } from '@/lib/competitor-read';
import { withAccessToken } from '@/lib/connections';
import { McpToolError, accountArg, defineTool, findPublications, resolveAccount } from './tool';

// Buscar la competencia de varios productos en Mercado Libre desde el servidor de la app, sin
// navegar con un navegador. Los resultados salen de la página pública de resultados, que marca
// las publicidades: la búsqueda de la API ya no se puede usar con la llave de una cuenta. El
// detalle y las preguntas van por la API y, si no deja, por la página de la publicación. Solo
// lee: lo que se elige se carga después con save_competitors o save_information_batch.

const MAX_SEARCHES = 25;
// La respuesta no pasa de esto: si se pasa, se cortan las preguntas.
const MAX_CHARS = 30_000;
// Cuánto dura una vuelta, y las pausas entre pedidos para no cargar al canal.
const TOTAL_MS = 45_000;
// Entre dos páginas públicas, de 2 a 3 segundos: más seguido, Mercado Libre muestra su página anti robots.
export const competitorPace = { betweenCallsMs: 250, pageMinMs: 2000, pageMaxMs: 3000, sleep: (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms)) };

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


/** Lo que dice Mercado Libre cuando no deja, para mostrar. */
function reason(e: unknown): string {
  if (e instanceof BlockedError || e instanceof ResearchError) return e.message;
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
  publicaciones_del_canal: z.preprocess(asList, z.array(z.string().min(1)).max(20).optional()).describe('En vez de buscar: los códigos o los links de publicaciones de la competencia que ya se conocen (MLA123456789). No lee la página de resultados: trae el detalle y las preguntas de esas.'),
});

const tool = defineTool({
  name: 'search_channel_competitors',
  section: ['pipeline', 'productos'],
  title: 'Buscar la competencia de varios productos en el canal',
  description:
    'Busca la competencia de hasta 25 productos en Mercado Libre desde el servidor de la app, sin navegar con un navegador. Si Mercado Libre le muestra su página anti robots al servidor (la respuesta lo dice en se_corto y en por_el_navegador), se puede leer desde el navegador de la persona: con por_el_navegador true no lee nada desde el servidor, deja pedida la lectura con las mismas búsquedas y filtros y devuelve lectura, su id. La hace la extensión de Chrome de Studio MRB (la de clips, versión 0.5.0 o más nueva), que pregunta cada minuto: hace falta Chrome abierto con la sesión de la app y la de Mercado Libre; abre una ventana aparte, va a la página de resultados, a la de cada publicación y a la de sus preguntas, de a una cada 2 o 3 segundos, y le manda el HTML a la app, que lo lee con los mismos lectores. Si aparece un captcha se frena y lo dice. Para ver cómo va y el resultado, llamala con lectura y ese id: devuelve estado (pedida, en curso, terminada o frenada), paginas_leidas y, con lo leído, busquedas con el mismo formato de siempre, con de_donde «navegador». Los resultados salen de la página pública de resultados, salteando las publicidades que esa página marca (la búsqueda de la API ya no se puede usar con la llave de una cuenta). El detalle de cada resultado se lee por la API de publicaciones, de a 20, y si no deja, de la página pública de la publicación; las preguntas, por la API y si no deja, de la página pública de preguntas. de_donde dice cómo se leyó cada resultado: api o pagina. Cada búsqueda lleva una publicación del producto y, si se quiere, texto, marca y numero_de_pieza. Con publicaciones_del_canal (códigos o links de publicaciones de la competencia que ya se conocen) no lee la página de resultados: trae el detalle y las preguntas de esas, que es lo que sirve cuando Mercado Libre le muestra la página anti robots al servidor. Sin texto se arma con el tipo, la marca y el número de pieza de la ficha; con numero_de_pieza, se suma al texto. marca y numero_de_pieza dejan solo los resultados que coinciden con lo que dice la publicación del competidor; los que no lo dicen quedan afuera y se cuentan en descartados. categoria no se puede aplicar en la página pública. De cada resultado, en corto: titulo, link, de_donde, vendedor, precio, precio_antes_del_descuento, cuotas_sin_interes, envio_gratis, vendidos, marca, numero_de_pieza, codigo_oem, origen y tornillos_de_tapa_incluidos; detalle_no_leido si solo se tiene lo de la página de resultados. coincide_marca y coincide_numero_de_pieza dicen si son los de la ficha (null si el competidor no lo dice). Nunca trae las publicaciones de la tienda propia. con_preguntas suma las últimas 10 preguntas de cada resultado. Entre dos páginas públicas espera de 2 a 3 segundos, así que leyendo por páginas entran pocas búsquedas por vuelta: lo que no entra vuelve en quedan. Si Mercado Libre muestra su página anti robots, es el error de esa búsqueda, no «sin resultados», y las que faltan vuelven en quedan sin pedirle más. No guarda nada: lo que se elige se carga con save_competitors o save_information_batch. La respuesta no pasa de unos 30.000 caracteres: si se pasa, corta las preguntas y lo avisa. Cuando Mercado Libre frena al servidor, las búsquedas que no se hicieron quedan solas en una cola (en_cola, con su id de lectura): la app las reintenta desde su servidor, de a una búsqueda cada 10 minutos, espera 50 minutos cada vez que la frenan de nuevo y le avisa a la persona cuando termina; no hace falta esperar ni volver a pedirlas. Por el navegador, la extensión (versión 0.7.0 o más nueva) lee una página cada 4 a 9 segundos y descansa 1 o 2 minutos entre una búsqueda y la otra; con un captcha la lectura queda en pausa con lo leído guardado y sigue sola desde donde quedó cuando la persona lo resuelve en esa ventana. Con lectura, avance dice cuántas búsquedas faltan y tiempo_estimado cuánto falta. En una búsqueda por texto, lo que la página lista y no se puede abrir como publicación (publicidades, productos de catálogo) se saltea y no ocupa lugar: los resultados son publicaciones leídas. Las preguntas que la app no puede leer no se devuelven y se cuentan en preguntas_que_no_se_pudieron_leer. Con lectura y pagina_guardada se puede mirar el HTML de las páginas que mandó la extensión, para entender una lectura que salió mal.',
  input: z.object({
    cuenta: accountArg,
    busquedas: z.preprocess(asList, z.array(searchInput).min(1).max(MAX_SEARCHES).optional()),
    por_el_navegador: z
      .preprocess(asBoolean, z.boolean().default(false))
      .describe('true = no lee desde el servidor: deja pedida la lectura para que la haga la extensión de Chrome de Studio MRB desde el navegador de la persona, donde Mercado Libre no muestra su página anti robots. Devuelve lectura, el id para consultar después.'),
    lectura: z.string().optional().describe('El id de una lectura pedida con por_el_navegador: dice cómo va y, cuando terminó, devuelve el resultado con el mismo formato.'),
    pagina_guardada: z.string().max(200).optional().describe('Con lectura: "lista" muestra las páginas de esa lectura cuyo HTML quedó guardado (las primeras de cada tipo y las que algo no se pudo leer, por 14 días); o la clave de una, para ver su HTML.'),
    buscar: z.string().max(300).optional().describe('Con pagina_guardada: un texto a buscar en el HTML. Devuelve cada lugar donde aparece, con lo que tiene alrededor.'),
    desde: z.coerce.number().int().min(0).optional().describe('Con pagina_guardada: desde qué carácter del HTML.'),
    largo: z.coerce.number().int().min(100).max(24000).optional().describe('Con pagina_guardada: cuántos caracteres, o cuántos alrededor de cada aparición con buscar.'),
    por_busqueda: z.coerce.number().int().min(1).max(20).default(10).describe('Cuántos resultados por búsqueda.'),
    con_preguntas: z.preprocess(asBoolean, z.boolean().default(false)).describe('Trae las últimas 10 preguntas de cada resultado.'),
  }),
  readOnly: true,
  async run(ctx, args) {
    const account = await resolveAccount(ctx, args.cuenta);
    const started = Date.now();
    if (args.lectura) {
      try {
        const readId = args.lectura.trim();
        if (args.pagina_guardada) {
          // El HTML que mandó la extensión, para mirar qué trae la página cuando un lector falla.
          if (args.pagina_guardada.trim().toLowerCase() === 'lista') {
            const pages = await savedReadPages(ctx.db, { accountId: account.id, readId });
            return { lectura: readId, paginas_guardadas: pages.map((p) => ({ clave: p.key, tipo: p.kind, url: p.url, caracteres: p.size, ...(p.note ? { por_que: p.note } : {}) })), como_verlas: 'Volvé a llamar con pagina_guardada: la clave, y buscar o desde y largo.' };
          }
          const x = await savedReadPageExcerpt(ctx.db, { accountId: account.id, readId, key: args.pagina_guardada.trim(), find: args.buscar, from: args.desde, length: args.largo, around: args.largo });
          return {
            lectura: readId,
            pagina: { clave: x.key, tipo: x.kind, url: x.url, caracteres: x.size, ...(x.note ? { por_que: x.note } : {}) },
            ...(x.matches ? { apariciones: x.matches.total, se_muestran: x.matches.shown.map((m) => ({ en: m.at, html: m.text })) } : { desde: x.from, html: x.text }),
          };
        }
        const r = await competitorReadStatus(ctx.db, { accountId: account.id, readId });
        const server = r.mode === 'server';
        const estado = { PENDING: server ? 'en la cola: la app la lee sola, de a una búsqueda' : 'pedida, todavía no la tomó la extensión', RUNNING: server ? 'en la cola, avanzando' : 'en curso', PAUSED: 'en pausa por un captcha', DONE: 'terminada', STOPPED: 'frenada' }[r.status];
        const waiting = r.status === 'PENDING' || r.status === 'RUNNING' || r.status === 'PAUSED';
        return {
          lectura: r.id,
          estado,
          paginas_leidas: r.pagesRead,
          avance: { busquedas_pedidas: r.progress.searches, terminadas: r.progress.done, faltan: r.progress.left },
          ...(waiting && r.progress.left > 0
            ? { tiempo_estimado: server ? `Unos ${r.progress.left * 12} minutos si Mercado Libre no frena al servidor: lee una búsqueda cada 10 minutos. Cada vez que frena, espera 50 minutos antes de insistir.` : `Unos ${r.progress.minutesLeft} ${r.progress.minutesLeft === 1 ? 'minuto' : 'minutos'}, con las pausas, si no aparece un captcha. Faltan unas ${r.progress.pagesLeft} páginas.` }
            : {}),
          ...(r.stoppedWhy ? { [r.status === 'PAUSED' ? 'en_pausa_por' : server && waiting ? 'ultimo_freno' : 'se_freno_por']: r.stoppedWhy } : {}),
          ...(server && waiting && r.tries > 0 ? { intentos_frenados: `${r.tries} de ${SERVER_MAX_TRIES}` } : {}),
          ...(waiting
            ? {
                como_sigue: server
                  ? 'No hace falta esperar ni volver a pedirla: la app la reintenta sola y le avisa a quien la pidió cuando termina.'
                  : r.status === 'PAUSED'
                    ? 'Lo leído está guardado. Cuando la persona resuelve el captcha en la ventana que abrió la extensión, la lectura sigue sola desde donde quedó, sin pedirla de nuevo. Si cerró la ventana, la extensión la retoma en unos 10 minutos.'
                    : r.status === 'PENDING'
                      ? 'Hace falta Chrome abierto, con la extensión de Studio MRB, la sesión de la app y la de Mercado Libre. La extensión pregunta cada minuto. Volvé a consultar en un rato.'
                      : 'Lee una página cada 4 a 9 segundos y descansa 1 o 2 minutos entre una búsqueda y la otra. Volvé a consultar en un rato.',
              }
            : {}),
          ...((r.result ?? {}) as Record<string, unknown>),
        };
      } catch (e) {
        if (e instanceof CompetitorReadError) throw new McpToolError(e.message);
        throw e;
      }
    }
    if (!args.busquedas) throw new McpToolError('Mandá las búsquedas, o lectura para consultar una lectura pedida.');
    const found = await findPublications(ctx.db, account.id, args.busquedas.map((b) => b.publicacion));
    const pubs = new Map(
      (
        await ctx.db.publication.findMany({
          where: { id: { in: found.ids } },
          select: { id: true, externalId: true, storeId: true, product: { select: { productType: true, brand: true, partNumber: true } }, store: { select: { externalSellerId: true, name: true, connection: { select: { externalUserId: true, status: true } } } } },
        })
      ).map((p) => [p.id, p]),
    );
    // Cada búsqueda como la necesita una lectura que se hace después: por la extensión, o por la cola del servidor.
    const toRead = (list: NonNullable<typeof args.busquedas>) => {
      const wanted = [];
      const problems: Record<string, unknown>[] = [];
      for (const b of list) {
        const ref = b.publicacion.trim();
        const pub = pubs.get(found.byRef.get(ref) ?? '');
        if (!pub) {
          problems.push({ publicacion: ref, error: found.missing.find((m) => m.publicacion === ref)?.motivo ?? 'No hay una publicación con ese id o ese código en la cuenta.' });
          continue;
        }
        const part = b.numero_de_pieza?.trim() || null;
        const brand = b.marca?.trim() || null;
        const typed = b.texto?.trim();
        const text = [typed || [pub.product.productType, brand ?? pub.product.brand, part ? null : pub.product.partNumber].filter(Boolean).join(' '), part && !plain(typed).includes(plain(part)) ? part : null].filter(Boolean).join(' ').trim();
        const given = [...new Set((b.publicaciones_del_canal ?? []).flatMap((x) => { const m = /MLA-?(\d{6,})/i.exec(x); return m ? [`MLA${m[1]}`] : []; }))];
        if (!text && given.length === 0) {
          problems.push({ publicacion: pub.externalId ?? pub.id, error: 'No hay qué buscar: la ficha no tiene tipo, marca ni número de pieza. Mandá texto.' });
          continue;
        }
        wanted.push({
          ref,
          base: { publicacion: pub.externalId ?? pub.id, ficha: { tipo: pub.product.productType, marca: pub.product.brand, numero_de_pieza: pub.product.partNumber } },
          text,
          brand,
          part,
          given: given.length > 0 ? given : null,
          own: [pub.store.externalSellerId, pub.store.connection?.externalUserId, pub.store.name].filter((x): x is string => Boolean(x)),
        });
      }
      return { wanted, problems };
    };
    if (args.por_el_navegador) {
      // No se lee desde acá: queda pedido para la extensión, con las mismas búsquedas y los mismos filtros.
      const { wanted, problems } = toRead(args.busquedas);
      if (wanted.length === 0) return { cuenta: account.slug, busquedas: problems, aviso: 'No quedó nada para pedir.' };
      const id = await createCompetitorRead(ctx.db, { accountId: account.id, userId: ctx.userId, searches: wanted, perSearch: args.por_busqueda, withQuestions: args.con_preguntas });
      return {
        cuenta: account.slug,
        lectura: id,
        estado: 'pedida',
        busquedas_pedidas: wanted.length,
        ...(problems.length > 0 ? { no_se_pidieron: problems } : {}),
        como_sigue: 'La hace la extensión de Chrome de Studio MRB desde el navegador de la persona: hace falta Chrome abierto, con la sesión de la app y la de Mercado Libre. La extensión pregunta cada minuto, abre una ventana aparte y lee una página cada 4 a 9 segundos y descansa 1 o 2 minutos entre una búsqueda y la otra; si aparece un captcha queda en pausa y, cuando la persona lo resuelve en esa ventana, sigue sola desde donde quedó. Para ver el resultado, volvé a llamar con lectura y este id.',
      };
    }
    const rows: Record<string, unknown>[] = [];
    const left: string[] = [];
    // La búsqueda en la que Mercado Libre frenó: quedó a medias.
    const cutRefs: string[] = [];
    let calls = 0;
    let pages = 0;
    const paced = async <T>(run: () => Promise<T>): Promise<T> => {
      if (calls++ > 0) await competitorPace.sleep(competitorPace.betweenCallsMs);
      return run();
    };
    // Las páginas públicas van más espaciadas.
    const pacedPage = async <T>(run: () => Promise<T>): Promise<T> => {
      if (pages++ > 0) await competitorPace.sleep(Math.round(competitorPace.pageMinMs + Math.random() * (competitorPace.pageMaxMs - competitorPace.pageMinMs)));
      return run();
    };
    const late = () => Date.now() - started > TOTAL_MS;
    // Lo que la API ya no dejó leer en esta llamada no se le vuelve a pedir.
    let apiDetails = true;
    let apiQuestions = true;
    // Mercado Libre mostró su página anti robots: no se le pide más en esta llamada.
    let blocked: string | null = null;
    for (const b of args.busquedas) {
      const ref = b.publicacion.trim();
      const pub = pubs.get(found.byRef.get(ref) ?? '');
      if (!pub) {
        rows.push({ publicacion: ref, error: found.missing.find((m) => m.publicacion === ref)?.motivo ?? 'No hay una publicación con ese id o ese código en la cuenta.' });
        continue;
      }
      if (blocked || (rows.some((r) => r.resultados) && late())) {
        left.push(ref);
        continue;
      }
      const base = { publicacion: pub.externalId ?? pub.id, ficha: { tipo: pub.product.productType, marca: pub.product.brand, numero_de_pieza: pub.product.partNumber } };
      const part = b.numero_de_pieza?.trim() || null;
      const brand = b.marca?.trim() || null;
      const typed = b.texto?.trim();
      const text = [typed || [pub.product.productType, brand ?? pub.product.brand, part ? null : pub.product.partNumber].filter(Boolean).join(' '), part && !plain(typed).includes(plain(part)) ? part : null].filter(Boolean).join(' ').trim();
      const given = [...new Set((b.publicaciones_del_canal ?? []).flatMap((x) => { const m = /MLA-?(\d{6,})/i.exec(x); return m ? [`MLA${m[1]}`] : []; }))];
      if (b.publicaciones_del_canal && given.length === 0) {
        rows.push({ ...base, error: 'En publicaciones_del_canal no hay ningún código de publicación (MLA y sus números).' });
        continue;
      }
      if (!text && given.length === 0) {
        rows.push({ ...base, error: 'No hay qué buscar: la ficha no tiene tipo, marca ni número de pieza. Mandá texto.' });
        continue;
      }
      const connected = pub.store.connection?.status === 'ACTIVE';
      const own = new Set([pub.store.externalSellerId, pub.store.connection?.externalUserId, pub.store.name].filter((x): x is string => Boolean(x)).map((x) => x.toUpperCase()));
      const mine = (l: FoundListing) => (l.sellerId !== null && own.has(l.sellerId)) || (l.seller !== null && own.has(l.seller.toUpperCase()));
      try {
        const listed = given.length > 0 ? { ads: 0, results: given.map((code) => ({ code, title: null, link: `https://articulo.mercadolibre.com.ar/MLA-${code.slice(3)}`, price: null, sponsored: false })) } : await pacedPage(() => searchPublicListing(text));
        const run = async (token: string | null) => {
          // El detalle por la API, de a 20: de todos los que pueden hacer falta.
          const head = listed.results.slice(0, Math.max(args.por_busqueda * 2, 20));
          let details = new Map<string, FoundListing>();
          let detailProblem: string | null = null;
          if (token && apiDetails && head.length > 0) {
            try {
              details = await paced(() => listingDetails(token, head.map((l) => l.code)));
              // Respondió, pero sin ninguna: no deja leer las de otros vendedores.
              if (details.size === 0) apiDetails = false;
            } catch (e) {
              if (!apiRefused(e)) detailProblem = reason(e);
              apiDetails = false;
            }
          }
          const same = (theirs: string | null, ours: string | null | undefined) => (theirs && ours ? plain(theirs) === plain(ours) : null);
          type Fact = { l: FoundListing; from: 'api' | 'pagina'; read: boolean; theirBrand: string | null; theirPart: string | null; brandOk: boolean | null; partOk: boolean | null };
          const kept: Fact[] = [];
          let dropped = 0;
          let ownFound = 0;
          let unread = 0;
          for (const r of head) {
            if (kept.length >= args.por_busqueda) break;
            const start: FoundListing = { code: r.code, title: r.title, link: r.link, sellerId: null, seller: null, price: r.price, priceBefore: null, installments: null, freeShipping: null, sold: null, attributes: [] };
            let l = start;
            let from: Fact['from'] = 'pagina';
            let read = false;
            const api = details.get(r.code);
            if (api) {
              l = { ...start, ...api, title: api.title ?? r.title, link: api.link ?? r.link, price: api.price ?? r.price };
              from = 'api';
              read = true;
            } else if (!late() && !blocked) {
              // Por la página pública de la publicación.
              try {
                const page = await pacedPage(() => itemFromPage(r.code));
                const p = page.listing;
                l = { ...start, ...p, title: p.title ?? r.title, price: p.price ?? r.price };
                read = page.found.length > 0;
              } catch (e) {
                if (e instanceof BlockedError) blocked = e.message;
                else detailProblem = detailProblem ?? reason(e);
              }
            }
            if (!read) unread++;
            if (mine(l)) {
              ownFound++;
              continue;
            }
            const theirBrand = attr(l, 'BRAND');
            const theirPart = attr(l, 'PART_NUMBER', 'MPN');
            if ((brand && same(theirBrand, brand) !== true) || (part && same(theirPart, part) !== true)) {
              dropped++;
              continue;
            }
            kept.push({ l, from, read, theirBrand, theirPart, brandOk: same(theirBrand, pub.product.brand), partOk: same(theirPart, pub.product.partNumber) });
          }
          const questions = new Map<string, { list: ListingQuestion[]; from: 'api' | 'pagina' } | string>();
          if (args.con_preguntas) {
            for (const f of kept) {
              if (late() || blocked) {
                questions.set(f.l.code, blocked ?? 'No se llegó a leer en esta vuelta.');
                continue;
              }
              try {
                if (token && apiQuestions) {
                  try {
                    questions.set(f.l.code, { list: await paced(() => listingQuestions(token, f.l.code)), from: 'api' });
                    continue;
                  } catch (e) {
                    if (!apiRefused(e)) throw e;
                    apiQuestions = false;
                  }
                }
                const { list, bad } = cleanQuestions(await pacedPage(() => questionsFromPage(f.l.code)));
                questions.set(f.l.code, bad > 0 && list.length === 0 ? `La página traía ${bad} ${bad === 1 ? 'pregunta' : 'preguntas'} y la app no las pudo leer.` : { list, from: 'pagina' });
              } catch (e) {
                if (e instanceof BlockedError) blocked = e.message;
                questions.set(f.l.code, reason(e));
              }
            }
          }
          return { kept, dropped, ownFound, unread, questions, detailProblem };
        };
        const out = connected ? await withAccessToken(ctx.db, pub.storeId, (token) => run(token)) : await run(null);
        rows.push({
          ...base,
          ...(given.length > 0 ? { publicaciones_pedidas: given.length } : { se_busco: text }),
          ...(b.categoria ? { aviso_de_categoria: 'La categoría no se puede aplicar leyendo la página pública de resultados: se buscó por el texto.' } : {}),
          ...(brand || part ? { filtros: { ...(brand ? { marca: brand } : {}), ...(part ? { numero_de_pieza: part } : {}) }, descartados_por_no_coincidir: out.dropped } : {}),
          ...(given.length > 0 ? {} : { encontrados_en_la_pagina: listed.results.length }),
          ...(listed.ads > 0 ? { publicidades_que_se_saltearon: listed.ads } : {}),
          ...(out.ownFound > 0 ? { de_la_tienda_propia_que_se_sacaron: out.ownFound } : {}),
          ...(out.unread > 0 ? { sin_detalle: out.unread, aviso: `De ${out.unread} ${out.unread === 1 ? 'publicación' : 'publicaciones'} no se pudo leer el detalle${out.detailProblem ? `: ${out.detailProblem}` : blocked ? `: ${blocked}` : late() ? ': no entraron en el tiempo de esta vuelta.' : '.'} Van con lo que muestra la página de resultados.` } : {}),
          ...(blocked ? { se_corto: blocked } : {}),
          resultados: out.kept.map((f) => competitorOut(f, out.questions.get(f.l.code))),
        });
        if (blocked) cutRefs.push(ref);
      } catch (e) {
        if (e instanceof McpToolError) throw e;
        if (e instanceof BlockedError) {
          blocked = e.message;
          cutRefs.push(ref);
        }
        rows.push({ ...base, se_busco: text, error: reason(e) });
      }
    }
    // Lo que Mercado Libre no dejó leer queda en una cola: la app lo reintenta sola más tarde, de a una búsqueda, y avisa.
    let queued: { id: string; count: number } | null = null;
    if (blocked) {
      const again = toRead(args.busquedas.filter((b) => [...cutRefs, ...left].includes(b.publicacion.trim()))).wanted;
      if (again.length > 0) queued = { id: await createCompetitorRead(ctx.db, { accountId: account.id, userId: ctx.userId, searches: again, perSearch: args.por_busqueda, withQuestions: args.con_preguntas, mode: 'server' }), count: again.length };
    }
    const result: Record<string, unknown> = {
      cuenta: account.slug,
      busquedas: rows,
      ...(queued
        ? {
            en_cola: {
              lectura: queued.id,
              busquedas: queued.count,
              como_sigue: 'Esas búsquedas quedaron en una cola: la app las reintenta sola desde su servidor, de a una búsqueda cada 10 minutos (si Mercado Libre la frena de nuevo, espera 50 minutos), y le avisa a la persona cuando termina. No hace falta esperar ni volver a pedirlas. Para ver cómo va o el resultado, llamá con lectura: ese id. Si se necesita ya, pedilas con por_el_navegador: true.',
            },
          }
        : {}),
      ...(left.length > 0 ? { quedan: left, aviso: blocked ? `Mercado Libre frenó la lectura (${blocked}) Las búsquedas de quedan no se hicieron: probalas más tarde, de a pocas.` : 'No entraron todas en esta vuelta: volvé a llamar con las búsquedas de quedan.' } : {}),
      ...(blocked ? { por_el_navegador: 'Mercado Libre le mostró su página anti robots al servidor de la app. Volvé a llamar con las mismas búsquedas y por_el_navegador: true: la lee la extensión de Chrome desde el navegador de la persona, donde eso no pasa.' } : {}),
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
