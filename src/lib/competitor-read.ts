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
  // Las preguntas que la página traía y no se pudieron leer, por publicación.
  badQuestions?: Record<string, number>;
};

// mode: quién la lee. browser: la extensión de Chrome. server: la app, sola, de a una búsqueda por hora.
// tries: cuántas veces Mercado Libre frenó al servidor en esta lectura.
// waitUntil: en la cola del servidor, hasta cuándo se espera antes de seguir.
export type ReadState = { perSearch: number; withQuestions: boolean; searches: ReadSearch[]; mode?: 'browser' | 'server'; tries?: number; waitUntil?: string | null };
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
    if (!read) {
      unread++;
      // En una búsqueda por texto, lo que no se pudo abrir como publicación no ocupa un lugar: suele ser una
      // publicidad o un producto de catálogo que la página lista como si fuera un resultado. Las pedidas por su código quedan, avisadas.
      if (!s.given) continue;
    }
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

const badQuestionsOf = (s: ReadSearch, kept: CompetitorFact[]) => kept.reduce((n, f) => n + (s.badQuestions?.[f.l.code] ?? 0), 0);

// Textos de la página que no son una pregunta ni una respuesta: el link de denunciar y parecidos.
const NOT_A_QUESTION = /^(denunciar|responder|preguntar|ver m[aá]s|ver todas las preguntas)\.?$/i;

/** Las preguntas bien leídas, y cuántas se descartaron porque lo leído no era una pregunta. */
export function cleanQuestions(list: ListingQuestion[]): { list: ListingQuestion[]; bad: number } {
  const good: ListingQuestion[] = [];
  let bad = 0;
  for (const q of list) {
    const text = q.text.trim();
    if (!text || NOT_A_QUESTION.test(text)) {
      bad++;
      continue;
    }
    const answer = q.answer?.trim() || null;
    // Una respuesta que es el texto de un link no es una respuesta: la pregunta queda, sin ella.
    good.push({ ...q, text, ...(answer && NOT_A_QUESTION.test(answer) ? { answer: null, answeredAt: null } : { answer }) });
  }
  return { list: good, bad };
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
      ...(w.unread > 0
        ? s.given
          ? { sin_detalle: w.unread, aviso: `De ${w.unread} ${w.unread === 1 ? 'publicación' : 'publicaciones'} no se pudo leer el detalle.` }
          : { salteados_por_no_ser_publicaciones: w.unread, aviso: `${w.unread} ${w.unread === 1 ? 'resultado de la página no era una publicación que se pueda abrir (publicidad o producto de catálogo): se salteó' : 'resultados de la página no eran publicaciones que se puedan abrir (publicidades o productos de catálogo): se saltearon'} y no ${w.unread === 1 ? 'ocupa' : 'ocupan'} lugar.` }
        : {}),
      ...(badQuestionsOf(s, w.kept) > 0 ? { preguntas_que_no_se_pudieron_leer: badQuestionsOf(s, w.kept), aviso_de_preguntas: 'La página traía preguntas que la app no pudo leer: no se devuelven.' } : {}),
      ...(w.need ? { incompleta: stopped ?? 'Faltan publicaciones por abrir.' } : {}),
      resultados: w.kept.map((f) => {
        const q = s.questions[f.l.code];
        return competitorOut(f, q === undefined ? (state.withQuestions ? (stopped ?? 'No se llegaron a leer.') : undefined) : typeof q === 'string' ? q : { list: q, from: 'navegador' });
      }),
    };
  });
  return {
    cuenta: account,
    leido_por: state.mode === 'server' ? 'la app, desde su servidor, en la cola de reintentos' : 'la extensión de Chrome, desde el navegador de la persona',
    busquedas: rows,
    ...(stopped ? { se_corto: stopped } : {}),
    siguiente: 'No se guardó nada. Lo que elijas se carga con save_competitors o save_information_batch.',
  };
}

const asJson = (v: unknown) => v as Prisma.InputJsonValue;
const readState = (raw: unknown) => raw as ReadState;

/** Deja pedida una lectura. La hace la extensión de Chrome de quien tenga la app y Mercado Libre abiertos. */
export async function createCompetitorRead(db: Db, args: { accountId: string; userId: string | null; searches: Omit<ReadSearch, 'listed' | 'ads' | 'error' | 'pages' | 'unread' | 'questions'>[]; perSearch: number; withQuestions: boolean; mode?: 'browser' | 'server' }): Promise<string> {
  if (args.searches.length === 0) throw new CompetitorReadError('No hay nada para leer.');
  const state: ReadState = {
    perSearch: args.perSearch,
    withQuestions: args.withQuestions,
    mode: args.mode ?? 'browser',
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

// Un pedido que nadie tomó en un día ya no se hace.
const STALE_MS = 24 * 3_600_000;
// A ritmo de persona: entre una página y la siguiente, y un descanso largo entre una búsqueda y la otra.
export const READ_PAUSE_MS = { min: 4000, max: 9000 };
export const SEARCH_PAUSE_MS = { min: 60_000, max: 120_000 };
// Después de un captcha, la lectura espera a la persona. Si nadie lo resuelve, la extensión la vuelve a tomar pasado este rato.
const CAPTCHA_WAIT_MS = 10 * 60_000;
// Cuánto lleva, más o menos, abrir y leer una página.
const PAGE_LOAD_MS = 4000;

/** La pausa antes de abrir ese paso: larga antes de cada búsqueda que no es la primera. */
export function pauseBefore(step: ReadStep): { min: number; max: number } {
  return step.kind === 'search' && !step.key.startsWith('0:') ? SEARCH_PAUSE_MS : READ_PAUSE_MS;
}

/** Cuánto falta: las búsquedas sin terminar, las páginas que quedan (estimadas) y el tiempo, con las pausas. */
export function readProgress(state: ReadState): { searches: number; done: number; left: number; pagesLeft: number; minutesLeft: number } {
  const perItem = state.withQuestions ? 2 : 1;
  let left = 0;
  let pagesLeft = 0;
  let pauses = 0;
  for (const [i, s] of state.searches.entries()) {
    if (s.error) continue;
    if (s.listed === null) {
      left++;
      pagesLeft += 1 + state.perSearch * perItem;
      if (i > 0) pauses++;
      continue;
    }
    const w = walk(s, state.perSearch);
    const missingQuestions = state.withQuestions ? w.kept.filter((f) => s.questions[f.l.code] === undefined).length : 0;
    if (!w.need && missingQuestions === 0) continue;
    left++;
    pagesLeft += (w.need ? Math.max(state.perSearch - w.kept.length, 1) * perItem : 0) + missingQuestions;
  }
  const perPage = PAGE_LOAD_MS + (READ_PAUSE_MS.min + READ_PAUSE_MS.max) / 2;
  const ms = pagesLeft * perPage + pauses * ((SEARCH_PAUSE_MS.min + SEARCH_PAUSE_MS.max) / 2);
  return { searches: state.searches.length, done: state.searches.length - left, left, pagesLeft, minutesLeft: Math.ceil(ms / 60_000) };
}

/** Para la extensión: la lectura pendiente más vieja de esas cuentas, con su próximo paso. Las de la cola del servidor no son para ella. */
export async function claimCompetitorRead(db: Db, args: { accountIds: string[]; now?: Date }): Promise<{ id: string; step: ReadStep } | null> {
  const now = args.now ?? new Date();
  const rows = await db.competitorRead.findMany({
    where: { accountId: { in: args.accountIds }, status: { in: ['PENDING', 'RUNNING', 'PAUSED'] }, createdAt: { gt: new Date(now.getTime() - STALE_MS) } },
    orderBy: { createdAt: 'asc' },
    take: 10,
  });
  for (const r of rows) {
    const state = readState(r.state);
    if (state.mode === 'server') continue;
    // En pausa por un captcha: se le da tiempo a la persona antes de abrir otra ventana.
    if (r.status === 'PAUSED' && r.lastStepAt && now.getTime() - r.lastStepAt.getTime() < CAPTCHA_WAIT_MS) continue;
    const step = nextStep(state);
    if (!step) {
      await finish(db, r.id, state, r.accountId, null, now);
      continue;
    }
    await db.competitorRead.update({ where: { id: r.id }, data: { status: 'RUNNING', stoppedWhy: null, lastStepAt: now } });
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

const CAPTCHA_TEXT = 'Mercado Libre pidió verificar que hay una persona (captcha) en el navegador. La lectura quedó en pausa, con lo leído guardado: resolvelo en esa ventana y sigue sola desde donde quedó.';

// Cuántas páginas se guardan por lectura, como mucho, y cuántas de cada tipo sin que haya fallado nada.
const KEEP_PAGES = 14;
const KEEP_PER_KIND = 2;
const KEEP_DAYS = 14;

/** Guarda el HTML de la página si es de las primeras de su tipo o si algo de ella no se pudo leer. */
async function keepPage(db: Db, args: { readId: string; key: string; kind: string; url: string; html: string; note: string | null }): Promise<void> {
  try {
    const have = await db.competitorReadPage.findMany({ where: { readId: args.readId }, select: { kind: true, key: true } });
    if (have.some((h) => h.key === args.key) || have.length >= KEEP_PAGES) return;
    if (!args.note && have.filter((h) => h.kind === args.kind).length >= KEEP_PER_KIND) return;
    await db.competitorReadPage.create({ data: { readId: args.readId, key: args.key, kind: args.kind, url: args.url, note: args.note, html: args.html } });
  } catch (e) {
    console.error('No se pudo guardar la página de la lectura.', e instanceof Error ? e.message : e);
  }
}

/** Borra las páginas guardadas hace más de dos semanas. */
export async function dropOldReadPages(db: Db, now = new Date()): Promise<number> {
  return (await db.competitorReadPage.deleteMany({ where: { createdAt: { lt: new Date(now.getTime() - KEEP_DAYS * 86_400_000) } } })).count;
}

/**
 * Anota en la lectura lo que trajo la página de un paso. blocked: era la página anti robots, no se anotó nada.
 * note: algo de la página no se pudo leer, para guardarla y mirarla.
 */
export function applyPage(state: ReadState, step: ReadStep, page: { html?: string | null; error?: string | null }): { blocked: string | null; note: string | null } {
  const [index, kind, code] = step.key.split(':');
  const s = state.searches[Number(index)];
  const html = page.html ?? '';
  if (page.error || !html) {
    // No se pudo abrir esa página: se sigue con las demás.
    const why = (page.error ?? 'La página llegó vacía.').slice(0, 300);
    if (kind === 'search') s.error = `No se pudo abrir la página de resultados: ${why}`;
    else if (kind === 'item') s.unread.push(code);
    else s.questions[code] = `No se pudo abrir la página de preguntas: ${why}`;
    return { blocked: null, note: null };
  }
  if (kind === 'search') {
    try {
      const listed = listedFromHtml(html);
      s.listed = listed.results;
      s.ads = listed.ads;
      return { blocked: null, note: listed.results.length === 0 ? 'La página de resultados no trajo ninguna publicación.' : null };
    } catch (e) {
      if (e instanceof BlockedError) return { blocked: e.message, note: null };
      throw e;
    }
  }
  if (kind === 'item') {
    const parsed = parseItemPage(html, code);
    const robot = parsed.found.length === 0 ? robotPage(html) : null;
    if (robot) return { blocked: `Mercado Libre mostró su página anti robots en vez de la publicación. ${robot}`, note: null };
    s.pages[code] = parsed;
    const l = parsed.listing;
    const missing = [parsed.found.length === 0 ? 'nada' : null, l.sold === null ? 'vendidos' : null, l.installments === null ? 'cuotas' : null, l.freeShipping === null ? 'envío' : null, l.seller === null ? 'vendedor' : null].filter(Boolean);
    return { blocked: null, note: missing.length > 0 ? `No se leyó: ${missing.join(', ')}.` : null };
  }
  const raw = parseQuestionsPage(html);
  if (raw.length === 0 && robotPage(html)) return { blocked: 'Mercado Libre mostró su página anti robots en vez de las preguntas.', note: null };
  const { list, bad } = cleanQuestions(raw);
  if (bad > 0) s.badQuestions = { ...(s.badQuestions ?? {}), [code]: bad };
  // Si la página traía preguntas y ninguna se pudo leer, se dice: no es lo mismo que no tener preguntas.
  s.questions[code] = bad > 0 && list.length === 0 ? `La página traía ${bad} ${bad === 1 ? 'pregunta' : 'preguntas'} y la app no las pudo leer.` : list;
  return { blocked: null, note: bad > 0 ? `${bad} preguntas no se pudieron leer.` : null };
}

/**
 * Lo que mandó la extensión de un paso: el HTML de la página, o que apareció un captcha, o que no se pudo abrir.
 * Devuelve el paso siguiente, o que terminó o quedó en pausa. Con un captcha la lectura no se pierde: queda en
 * pausa y sigue sola cuando la persona lo resuelve y la extensión manda esa misma página.
 */
export async function receiveCompetitorPage(
  db: Db,
  args: { accountIds: string[]; readId: string; key: string; html?: string | null; captcha?: boolean; error?: string | null; now?: Date },
): Promise<{ step: ReadStep | null; done: boolean; stopped: string | null; paused?: boolean }> {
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
  const pause = async (why: string) => {
    await db.competitorRead.update({ where: { id: r.id }, data: { status: 'PAUSED', stoppedWhy: why, lastStepAt: now, state: asJson(state) } });
    return { step: null, done: false, stopped: why, paused: true };
  };
  if (args.captcha) return pause(CAPTCHA_TEXT);
  const applied = applyPage(state, expected, { html: args.html, error: args.error });
  if (applied.blocked) return pause(`${applied.blocked} La lectura quedó en pausa, con lo leído guardado: si en esa ventana hay algo para resolver, resolvelo y sigue sola.`);
  if (args.html) await keepPage(db, { readId: r.id, key: expected.key, kind: expected.kind, url: expected.url, html: args.html, note: applied.note });
  const next = nextStep(state);
  if (!next) {
    await db.competitorRead.update({ where: { id: r.id }, data: { pagesRead: { increment: 1 } } });
    await finish(db, r.id, state, r.accountId, null, now);
    return { step: null, done: true, stopped: null };
  }
  await db.competitorRead.update({ where: { id: r.id }, data: { state: asJson(state), lastStepAt: now, pagesRead: { increment: 1 }, status: 'RUNNING', stoppedWhy: null } });
  return { step: next, done: false, stopped: null };
}

/** Cómo va una lectura, y su resultado cuando terminó o lo que alcanzó a leer si no terminó. */
export async function competitorReadStatus(db: Db, args: { accountId: string; readId: string }) {
  const r = await db.competitorRead.findFirst({ where: { id: args.readId, accountId: args.accountId } });
  if (!r) throw new CompetitorReadError('No hay una lectura con ese id en la cuenta.');
  const state = readState(r.state);
  const account = await db.account.findUnique({ where: { id: r.accountId }, select: { slug: true } });
  const closed = r.status === 'DONE' || r.status === 'STOPPED';
  const partial = closed ? r.result : readResult(state, account?.slug ?? '', r.status === 'PAUSED' ? (r.stoppedWhy ?? 'La lectura está en pausa.') : 'La lectura todavía está en curso.');
  return {
    id: r.id,
    status: r.status as 'PENDING' | 'RUNNING' | 'PAUSED' | 'DONE' | 'STOPPED',
    mode: state.mode ?? 'browser',
    tries: state.tries ?? 0,
    stoppedWhy: r.stoppedWhy,
    pagesRead: r.pagesRead,
    progress: readProgress(state),
    createdAt: r.createdAt,
    lastStepAt: r.lastStepAt,
    finishedAt: r.finishedAt,
    nextUrl: closed ? null : (nextStep(state)?.url ?? null),
    result: partial,
  };
}

// ───────────────────────────── Las páginas guardadas ─────────────────────────────

/** Las páginas guardadas de una lectura, sin su HTML. */
export async function savedReadPages(db: Db, args: { accountId: string; readId: string }) {
  const read = await db.competitorRead.findFirst({ where: { id: args.readId, accountId: args.accountId }, select: { id: true } });
  if (!read) throw new CompetitorReadError('No hay una lectura con ese id en la cuenta.');
  const rows = await db.competitorReadPage.findMany({ where: { readId: read.id }, orderBy: { createdAt: 'asc' }, select: { key: true, kind: true, url: true, note: true, html: true } });
  return rows.map((p) => ({ key: p.key, kind: p.kind, url: p.url, note: p.note, size: p.html.length }));
}

/**
 * Un pedazo del HTML de una página guardada: desde un lugar, o alrededor de cada lugar donde aparece un texto.
 * Sirve para mirar qué trae la página de verdad cuando un lector falla.
 */
export async function savedReadPageExcerpt(db: Db, args: { accountId: string; readId: string; key: string; find?: string | null; from?: number; length?: number; around?: number }) {
  const page = await db.competitorReadPage.findFirst({ where: { readId: args.readId, key: args.key, read: { accountId: args.accountId } } });
  if (!page) throw new CompetitorReadError('No hay una página guardada con esa clave en esa lectura.');
  const html = page.html;
  const base = { key: page.key, kind: page.kind, url: page.url, note: page.note, size: html.length };
  const find = args.find?.trim();
  if (!find) {
    const from = Math.max(args.from ?? 0, 0);
    return { ...base, from, text: html.slice(from, from + Math.min(Math.max(args.length ?? 6000, 200), 24_000)), matches: null };
  }
  const around = Math.min(Math.max(args.around ?? 700, 100), 6000);
  const lower = html.toLowerCase();
  const needle = find.toLowerCase();
  const places: number[] = [];
  for (let at = lower.indexOf(needle, Math.max(args.from ?? 0, 0)); at >= 0 && places.length < 400; at = lower.indexOf(needle, at + needle.length)) places.push(at);
  const shown = places.slice(0, Math.max(1, Math.floor(24_000 / (around * 2))));
  return { ...base, from: null, text: null, matches: { total: places.length, shown: shown.map((at) => ({ at, text: html.slice(Math.max(at - around, 0), at + needle.length + around) })) } };
}

// ───────────────────────────── La cola del servidor ─────────────────────────────
// Cuando el servidor de la app lee y Mercado Libre le muestra su página anti robots, las búsquedas que no se
// hicieron quedan en una lectura que la app reintenta sola, más tarde y de a una búsqueda por vuelta. Cuando
// termina, o cuando ya no tiene sentido seguir insistiendo, avisa a quien la pidió.

// Cuánto se espera entre un intento y otro, y cuántas veces se insiste si Mercado Libre sigue frenando.
const SERVER_RETRY_MS = 50 * 60_000;
// El descanso entre una búsqueda y la siguiente.
export const SERVER_GAP_MS = 10 * 60_000;
export const SERVER_MAX_TRIES = 12;

export type ServerReadDeps = { fetchPage: (url: string) => Promise<string>; sleep: (ms: number) => Promise<void>; notify: (a: { userId: string; accountId: string; readId: string; title: string; body: string }) => Promise<void> };

/**
 * En la tarea de cada hora: toma la lectura más vieja de la cola del servidor y lee una búsqueda entera, con pausas
 * entre páginas. Si Mercado Libre frena, queda para la próxima vuelta. Devuelve qué pasó, o null si no había nada.
 */
export async function serverReadPass(db: Db, deps: ServerReadDeps, opts: { budgetMs: number; now?: Date } = { budgetMs: 40_000 }): Promise<{ id: string; pages: number; outcome: 'done' | 'blocked' | 'more' | 'gave-up' } | null> {
  const started = Date.now();
  const now = opts.now ?? new Date();
  const rows = await db.competitorRead.findMany({ where: { status: { in: ['PENDING', 'RUNNING'] }, createdAt: { gt: new Date(now.getTime() - 7 * STALE_MS) } }, orderBy: { createdAt: 'asc' }, take: 40 });
  const r = rows.find((x) => {
    const st = readState(x.state);
    // Recién pedida o a medias de una búsqueda: sigue en la próxima vuelta. Entre búsquedas, o frenada: espera.
    return st.mode === 'server' && (!st.waitUntil || now.getTime() >= new Date(st.waitUntil).getTime());
  });
  if (!r) return null;
  const state = readState(r.state);
  const tell = async (title: string, body: string) => {
    if (r.createdById) await deps.notify({ userId: r.createdById, accountId: r.accountId, readId: r.id, title, body }).catch(() => undefined);
  };
  let pages = 0;
  const first = nextStep(state);
  const search = first?.key.split(':')[0] ?? null;
  for (let step = first; step; step = nextStep(state)) {
    // De a una búsqueda por vuelta, y sin pasarse del tiempo.
    if (step.key.split(':')[0] !== search || Date.now() - started > opts.budgetMs) {
      // Terminó esa búsqueda: descansa antes de la siguiente. Se acabó el tiempo: sigue en la próxima vuelta.
      state.waitUntil = step.key.split(':')[0] !== search ? new Date(now.getTime() + SERVER_GAP_MS).toISOString() : null;
      await db.competitorRead.update({ where: { id: r.id }, data: { state: asJson(state), status: 'RUNNING', lastStepAt: now, pagesRead: { increment: pages } } });
      return { id: r.id, pages, outcome: 'more' };
    }
    if (pages > 0) await deps.sleep(Math.round(2000 + Math.random() * 1500));
    let html: string | null = null;
    let error: string | null = null;
    let blocked: string | null = null;
    try {
      html = await deps.fetchPage(step.url);
    } catch (e) {
      if (e instanceof BlockedError) blocked = e.message;
      else error = e instanceof Error ? e.message : 'No se pudo abrir.';
    }
    if (!blocked) blocked = applyPage(state, step, { html, error }).blocked;
    if (blocked) {
      state.tries = (state.tries ?? 0) + 1;
      if (state.tries >= SERVER_MAX_TRIES) {
        const why = `Mercado Libre frenó al servidor de la app ${state.tries} veces seguidas. La app dejó de insistir: pedila por el navegador (por_el_navegador: true).`;
        await db.competitorRead.update({ where: { id: r.id }, data: { pagesRead: { increment: pages } } });
        await finish(db, r.id, state, r.accountId, why, now);
        await tell('La lectura de competencia en cola no se pudo terminar', why);
        return { id: r.id, pages, outcome: 'gave-up' };
      }
      state.waitUntil = new Date(now.getTime() + SERVER_RETRY_MS).toISOString();
      await db.competitorRead.update({ where: { id: r.id }, data: { state: asJson(state), status: 'RUNNING', stoppedWhy: blocked, lastStepAt: now, pagesRead: { increment: pages } } });
      return { id: r.id, pages, outcome: 'blocked' };
    }
    pages++;
    // Una página que respondió bien: lo que frenó antes ya no cuenta.
    state.tries = 0;
  }
  await db.competitorRead.update({ where: { id: r.id }, data: { pagesRead: { increment: pages } } });
  await finish(db, r.id, state, r.accountId, null, now);
  const p = readProgress(state);
  await tell('Terminó la lectura de competencia que estaba en cola', `Se leyeron ${p.searches} ${p.searches === 1 ? 'búsqueda' : 'búsquedas'}. El resultado se ve con search_channel_competitors y lectura: ${r.id}.`);
  return { id: r.id, pages, outcome: 'done' };
}

/** Cómo lee y avisa la cola del servidor de verdad. */
export function serverReadDeps(db: Db): ServerReadDeps {
  return {
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    fetchPage: async (url) => {
      const { get } = await import('@/channels/mercadolibre/research');
      const { ResearchError } = await import('@/channels/research-types');
      try {
        return await (await get(url, 'text/html')).text();
      } catch (e) {
        if (e instanceof ResearchError && e.blocked) throw new BlockedError(`Mercado Libre no dejó leer la página (${e.message.replace(/^Mercado Libre /, '').replace(/\.$/, '')}).`);
        throw e;
      }
    },
    notify: async (a) => {
      const { notify } = await import('@/lib/notifications');
      const account = await db.account.findUnique({ where: { id: a.accountId }, select: { slug: true } });
      await notify(db, { userIds: [a.userId], accountId: a.accountId, kind: 'competencia', title: a.title, body: a.body, link: account ? `/a/${account.slug}/pipeline` : null, key: `competencia:${a.readId}:${a.title}` });
    },
  };
}
