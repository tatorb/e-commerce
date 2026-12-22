import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { BlockedError, itemLink, listedFromHtml, parseItemPage, parseQuestionsPage, questionsLink, robotPage, searchLink, type FoundListing, type ListedResult, type ListingQuestion } from '@/channels/mercadolibre/competitors';
import { attr, competitorOut, sameValue, type CompetitorFact } from './competitor-format';

// La competencia leída desde el navegador de la persona. El servidor de la app recibe la página
// anti robots de Mercado Libre; el Chrome de la persona, no. La app arma el pedido y dice qué
// página abrir en cada paso; la extensión la abre, a ritmo humano, y manda el HTML; la app lo lee
// con los mismos lectores de siempre y arma el resultado con el mismo formato que
// search_channel_competitors. Si aparece un captcha, se frena. Recibe la base por parámetro para
// poder probarlo.

type Db = PrismaClient;

export class CompetitorReadError extends Error {}

export type ReadSearch = {
  ref: string;
  base: { publicacion: string; ficha: { tipo: string | null; marca: string | null; numero_de_pieza: string | null } };
  text: string;
  brand: string | null;
  part: string | null;
  // Los códigos pedidos, en vez de buscar. Null: se busca por el texto.
  given: string[] | null;
  // La tienda propia, para sacarla de los resultados.
  own: string[];
  listed: ListedResult[] | null;
  ads: number;
  error: string | null;
  pages: Record<string, { listing: FoundListing; found: string[] }>;
  // Las que no se pudieron abrir: no se vuelven a pedir.
  unread: string[];
  questions: Record<string, ListingQuestion[] | string>;
};

export type ReadState = { perSearch: number; withQuestions: boolean; searches: ReadSearch[] };
export type ReadStep = { key: string; kind: 'search' | 'item' | 'questions'; url: string };

// Cuántas publicaciones se miran, como mucho, para juntar las pedidas.
const headOf = (s: ReadSearch, perSearch: number) => (s.listed ?? []).slice(0, Math.max(perSearch * 2, 20));

/** Las que quedan de una búsqueda con lo leído hasta ahora, y la próxima que hace falta abrir para seguir. */
function walk(s: ReadSearch, perSearch: number): { kept: CompetitorFact[]; dropped: number; ownFound: number; unread: number; need: string | null } {
  const own = new Set(s.own.map((x) => x.toUpperCase()));
  const kept: CompetitorFact[] = [];
  let dropped = 0;
  let ownFound = 0;
  let unread = 0;
  for (const r of headOf(s, perSearch)) {
    if (kept.length >= perSearch) break;
    const page = s.pages[r.code];
    if (!page && !s.unread.includes(r.code)) return { kept, dropped, ownFound, unread, need: r.code };
    const start: FoundListing = { code: r.code, title: r.title, link: r.link, sellerId: null, seller: null, price: r.price, priceBefore: null, installments: null, freeShipping: null, sold: null, attributes: [] };
    const l = page ? { ...start, ...page.listing, title: page.listing.title ?? r.title, price: page.listing.price ?? r.price } : start;
    const read = Boolean(page && page.found.length > 0);
    if (!read) unread++;
    if ((l.sellerId !== null && own.has(l.sellerId)) || (l.seller !== null && own.has(l.seller.toUpperCase()))) {
      ownFound++;
      continue;
    }
    const theirBrand = attr(l, 'BRAND');
    const theirPart = attr(l, 'PART_NUMBER', 'MPN');
    if ((s.brand && sameValue(theirBrand, s.brand) !== true) || (s.part && sameValue(theirPart, s.part) !== true)) {
      dropped++;
      continue;
    }
    kept.push({ l, from: 'navegador', read, theirBrand, theirPart, brandOk: sameValue(theirBrand, s.base.ficha.marca), partOk: sameValue(theirPart, s.base.ficha.numero_de_pieza) });
  }
  return { kept, dropped, ownFound, unread, need: null };
}

/** La próxima página que hay que abrir. Null: no falta ninguna. */
export function nextStep(state: ReadState): ReadStep | null {
  for (const [i, s] of state.searches.entries()) {
    if (s.error) continue;
    if (s.listed === null) return { key: `${i}:search`, kind: 'search', url: searchLink(s.text) };
    const w = walk(s, state.perSearch);
    if (w.need) return { key: `${i}:item:${w.need}`, kind: 'item', url: itemLink(w.need) };
    if (state.withQuestions) {
      const missing = w.kept.find((f) => s.questions[f.l.code] === undefined);
      if (missing) return { key: `${i}:questions:${missing.l.code}`, kind: 'questions', url: questionsLink(missing.l.code) };
    }
  }
  return null;
}

/** El resultado, con el mismo formato que search_channel_competitors. */
export function readResult(state: ReadState, account: string, stopped: string | null = null) {
  const rows = state.searches.map((s) => {
    if (s.error) return { ...s.base, se_busco: s.text, error: s.error };
    if (s.listed === null) return { ...s.base, se_busco: s.text, sin_leer: stopped ?? 'Todavía no se leyó.' };
    const w = walk(s, state.perSearch);
    return {
      ...s.base,
      ...(s.given ? { publicaciones_pedidas: s.given.length } : { se_busco: s.text, encontrados_en_la_pagina: s.listed.length }),
      ...(s.brand || s.part ? { filtros: { ...(s.brand ? { marca: s.brand } : {}), ...(s.part ? { numero_de_pieza: s.part } : {}) }, descartados_por_no_coincidir: w.dropped } : {}),
      ...(s.ads > 0 ? { publicidades_que_se_saltearon: s.ads } : {}),
      ...(w.ownFound > 0 ? { de_la_tienda_propia_que_se_sacaron: w.ownFound } : {}),
      ...(w.unread > 0 ? { sin_detalle: w.unread, aviso: `De ${w.unread} ${w.unread === 1 ? 'publicación' : 'publicaciones'} no se pudo leer el detalle.` } : {}),
      ...(w.need ? { incompleta: stopped ?? 'Faltan publicaciones por abrir.' } : {}),
      resultados: w.kept.map((f) => {
        const q = s.questions[f.l.code];
        return competitorOut(f, q === undefined ? (state.withQuestions ? (stopped ?? 'No se llegaron a leer.') : undefined) : typeof q === 'string' ? q : { list: q, from: 'navegador' });
      }),
    };
  });
  return {
    cuenta: account,
    leido_por: 'la extensión de Chrome, desde el navegador de la persona',
    busquedas: rows,
    ...(stopped ? { se_corto: stopped } : {}),
    siguiente: 'No se guardó nada. Lo que elijas se carga con save_competitors o save_information_batch.',
  };
}

const asJson = (v: unknown) => v as Prisma.InputJsonValue;
const readState = (raw: unknown) => raw as ReadState;

/** Deja pedida una lectura. La hace la extensión de Chrome de quien tenga la app y Mercado Libre abiertos. */
export async function createCompetitorRead(db: Db, args: { accountId: string; userId: string | null; searches: Omit<ReadSearch, 'listed' | 'ads' | 'error' | 'pages' | 'unread' | 'questions'>[]; perSearch: number; withQuestions: boolean }): Promise<string> {
  if (args.searches.length === 0) throw new CompetitorReadError('No hay nada para leer.');
  const state: ReadState = {
    perSearch: args.perSearch,
    withQuestions: args.withQuestions,
    searches: args.searches.map((s) => ({
      ...s,
      listed: s.given ? s.given.map((code) => ({ code, title: null, link: itemLink(code), price: null, sponsored: false })) : null,
      ads: 0,
      error: null,
      pages: {},
      unread: [],
      questions: {},
    })),
  };
  return (await db.competitorRead.create({ data: { accountId: args.accountId, createdById: args.userId, state: asJson(state) }, select: { id: true } })).id;
}

// Un pedido que nadie tomó en un día ya no se hace. Una lectura sin avances en diez minutos se puede retomar.
const STALE_MS = 24 * 3_600_000;
export const READ_PAUSE_MS = { min: 2000, max: 3000 };

/** Para la extensión: la lectura pendiente más vieja de esas cuentas, con su próximo paso. */
export async function claimCompetitorRead(db: Db, args: { accountIds: string[]; now?: Date }): Promise<{ id: string; step: ReadStep } | null> {
  const now = args.now ?? new Date();
  const rows = await db.competitorRead.findMany({
    where: { accountId: { in: args.accountIds }, status: { in: ['PENDING', 'RUNNING'] }, createdAt: { gt: new Date(now.getTime() - STALE_MS) } },
    orderBy: { createdAt: 'asc' },
    take: 5,
  });
  for (const r of rows) {
    const state = readState(r.state);
    const step = nextStep(state);
    if (!step) {
      await finish(db, r.id, state, r.accountId, null, now);
      continue;
    }
    await db.competitorRead.update({ where: { id: r.id }, data: { status: 'RUNNING', lastStepAt: now } });
    return { id: r.id, step };
  }
  return null;
}

async function finish(db: Db, id: string, state: ReadState, accountId: string, stopped: string | null, now: Date) {
  const account = await db.account.findUnique({ where: { id: accountId }, select: { slug: true } });
  await db.competitorRead.update({
    where: { id },
    data: { status: stopped ? 'STOPPED' : 'DONE', stoppedWhy: stopped, finishedAt: now, state: asJson(state), result: asJson(readResult(state, account?.slug ?? '', stopped)) },
  });
}

/**
 * Lo que mandó la extensión de un paso: el HTML de la página, o que apareció un captcha, o que no se pudo abrir.
 * Devuelve el paso siguiente, o que terminó o se frenó.
 */
export async function receiveCompetitorPage(
  db: Db,
  args: { accountIds: string[]; readId: string; key: string; html?: string | null; captcha?: boolean; error?: string | null; now?: Date },
): Promise<{ step: ReadStep | null; done: boolean; stopped: string | null }> {
  const now = args.now ?? new Date();
  const r = await db.competitorRead.findFirst({ where: { id: args.readId, accountId: { in: args.accountIds } } });
  if (!r) throw new CompetitorReadError('Esa lectura no es de una cuenta que veas.');
  if (r.status === 'DONE' || r.status === 'STOPPED') return { step: null, done: r.status === 'DONE', stopped: r.stoppedWhy };
  const state = readState(r.state);
  const expected = nextStep(state);
  if (!expected) {
    await finish(db, r.id, state, r.accountId, null, now);
    return { step: null, done: true, stopped: null };
  }
  // Un paso repetido o viejo: se le vuelve a decir cuál toca.
  if (expected.key !== args.key) return { step: expected, done: false, stopped: null };
  const [index, kind, code] = expected.key.split(':');
  const s = state.searches[Number(index)];
  const stop = async (why: string) => {
    await finish(db, r.id, state, r.accountId, why, now);
    return { step: null, done: false, stopped: why };
  };
  const html = args.html ?? '';
  if (args.captcha) return stop('Mercado Libre pidió verificar que hay una persona (captcha) en el navegador. La lectura se frenó: resolvelo en esa ventana y pedila de nuevo.');
  if (args.error || !html) {
    // No se pudo abrir esa página: se sigue con las demás.
    const why = (args.error ?? 'La página llegó vacía.').slice(0, 300);
    if (kind === 'search') s.error = `No se pudo abrir la página de resultados: ${why}`;
    else if (kind === 'item') s.unread.push(code);
    else s.questions[code] = `No se pudo abrir la página de preguntas: ${why}`;
  } else if (kind === 'search') {
    try {
      const listed = listedFromHtml(html);
      s.listed = listed.results;
      s.ads = listed.ads;
    } catch (e) {
      if (e instanceof BlockedError) return stop(`${e.message} La lectura se frenó.`);
      throw e;
    }
  } else if (kind === 'item') {
    const parsed = parseItemPage(html, code);
    const robot = parsed.found.length === 0 ? robotPage(html) : null;
    if (robot) return stop(`Mercado Libre mostró su página anti robots en vez de la publicación. ${robot} La lectura se frenó.`);
    s.pages[code] = parsed;
  } else {
    const list = parseQuestionsPage(html);
    if (list.length === 0 && robotPage(html)) return stop('Mercado Libre mostró su página anti robots en vez de las preguntas. La lectura se frenó.');
    s.questions[code] = list;
  }
  const next = nextStep(state);
  if (!next) {
    await db.competitorRead.update({ where: { id: r.id }, data: { pagesRead: { increment: 1 } } });
    await finish(db, r.id, state, r.accountId, null, now);
    return { step: null, done: true, stopped: null };
  }
  await db.competitorRead.update({ where: { id: r.id }, data: { state: asJson(state), lastStepAt: now, pagesRead: { increment: 1 }, status: 'RUNNING' } });
  return { step: next, done: false, stopped: null };
}

/** Cómo va una lectura, y su resultado cuando terminó o lo que alcanzó a leer si se frenó. */
export async function competitorReadStatus(db: Db, args: { accountId: string; readId: string }) {
  const r = await db.competitorRead.findFirst({ where: { id: args.readId, accountId: args.accountId } });
  if (!r) throw new CompetitorReadError('No hay una lectura con ese id en la cuenta.');
  const state = readState(r.state);
  const account = await db.account.findUnique({ where: { id: r.accountId }, select: { slug: true } });
  const partial = r.status === 'DONE' || r.status === 'STOPPED' ? r.result : readResult(state, account?.slug ?? '', 'La lectura todavía está en curso.');
  return { id: r.id, status: r.status as 'PENDING' | 'RUNNING' | 'DONE' | 'STOPPED', stoppedWhy: r.stoppedWhy, pagesRead: r.pagesRead, createdAt: r.createdAt, lastStepAt: r.lastStepAt, finishedAt: r.finishedAt, nextUrl: r.status === 'DONE' || r.status === 'STOPPED' ? null : (nextStep(state)?.url ?? null), result: partial };
}

