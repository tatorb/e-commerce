import type { PrismaClient } from '@/generated/prisma/client';
import { ConnectError } from '@/channels/connect';
import { formatPrice } from '@/domain/money';
import type { SlotKind } from '@/domain/promo/plan';
import { CampaignError, repriceCampaignNow, sendCampaignNow } from '@/lib/channel-campaigns';
import { pushDrafts, PushError } from '@/lib/channel-push';
import { changeVolumeItems, VolumeError } from '@/lib/volume-campaigns';
import { evaluateProduct, TAKE_DOWN_REASONS, type ItemState } from './plan';
import { marginAt, type OutReason } from '@/domain/promo/entry';
import { loadProductPromo, type ProductPromo } from './product';
import { LOW_DISCOUNT_TEXT } from '@/channels/publish-types';
import { loadPromoSettings, PromoError } from './settings';
import { refreshPublications } from './sweep';

// Prender y apagar las ofertas en el canal siguiendo el almanaque, por forma
// de cobro: cada una con su código. Antes de prender se vuelve a sacar la
// rentabilidad con el costo del momento: si ya no deja el piso, no entra. Lo
// que el canal rechaza queda como "No se pudo" con el motivo y no se vuelve
// a mandar; solo se reintentan las fallas pasajeras del canal. Todo queda en la bitácora. Recibe la base
// por parámetro para poder probarlo.

type Db = PrismaClient;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
// Cuántos productos se trabajan a la vez.
const WORKERS = 2;
// La espera entre un pedido y el siguiente, y hasta cuánto se estira cuando el canal falla.
const PAUSE_MS = 300;
const MAX_PAUSE_MS = 5_000;
// Una falla pasajera del canal (errores 5xx, demasiados pedidos, no respondió): se reintenta pasado este tiempo.
const TRANSIENT_RETRY_MS = 10 * 60_000;
// También lo que pasa al cambiar un descuento propio por otro: el canal tarda en aceptar el nuevo después de sacar el viejo.
const TRANSIENT = /no candidates found|todav[ií]a no deja poner el descuento nuevo|Cambi[oó] tambi[eé]n en|\(código (5\d\d|429)\)|demasiados pedidos|no respondi|tard[oó] demasiado|fetch failed|timeout|la llave de la conexi[oó]n|volver a conectar|no est[aá] conectada/i;
// Una salida que el canal no acepta se vuelve a pedir recién al día siguiente.
const LEAVE_RETRY_MS = 24 * HOUR;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Cuánto queda tomada una forma de cobro por la corrida que la está mandando.
const CLAIM_MS = 10 * 60_000;
// La ventana de precios de una publicación vale estas horas: pasado eso se relee antes de anotar.
const WINDOW_FRESH_MS = 6 * HOUR;
// Cuánto más que el tiempo de la vuelta se espera a que un producto termine de prepararse.
const PREP_GRACE_MS = 4_000;
// Cuánto se espera, como mucho, la lectura de las ventanas de precios de un producto antes de seguir con lo demás.
const REFRESH_CAP_MS = 7_000;


export type DueAction = {
  itemId: string;
  slotId: string;
  productId: string;
  productName: string;
  publicationId: string;
  externalId: string | null;
  // ON: prender; OFF: apagar.
  action: 'ON' | 'OFF';
  // Al apagar: por qué se saca antes de que termine la franja. Null: terminó la franja.
  why: string | null;
  // Ya está adentro de la campaña: no se prende, se le cambia el precio a price. Antes tenía repriceFrom.
  reprice?: boolean;
  repriceFrom?: number | null;
  kind: SlotKind;
  layer: string;
  name: string;
  price: number | null;
  discountPct: number | null;
  marginPct: number | null;
  capped: boolean;
  stock: number | null;
  attempts: number;
  // Vigente hoy: la franja ya empezó, o es algo para apagar. false: una campaña a la que se entra unos días antes.
  current: boolean;
};

export type AppliedAction = DueAction & { ok: boolean; message: string | null; state: ItemState };

type ItemRow = Awaited<ReturnType<typeof loadItems>>[number];

const num = (v: { toString(): string } | null) => (v === null ? null : Number(v.toString()));

function loadItems(db: Db, where: { accountId: string; productIds?: string[]; itemIds?: string[] }) {
  return db.promotionSlotItem.findMany({
    where: {
      ...(where.itemIds ? { id: { in: where.itemIds } } : { state: { in: ['PLANNED', 'SCHEDULED', 'ON'] } }),
      slot: { accountId: where.accountId, ...(where.productIds ? { productId: { in: where.productIds } } : {}) },
    },
    orderBy: [{ slot: { start: 'asc' } }, { id: 'asc' }],
    include: { slot: { include: { product: { select: { name: true } } } }, publication: { select: { externalId: true } } },
  });
}

/** Un descuento propio prendido que las reglas marcaron para sacar antes de que termine su franja. */
const takenDown = (i: ItemRow) => i.state === 'ON' && i.slot.kind === 'OWN_DISCOUNT' && i.reason !== null && TAKE_DOWN_REASONS.includes(i.reason as OutReason);

const actionOf = (i: ItemRow, action: 'ON' | 'OFF', now: Date = new Date()): DueAction => ({
  why: action === 'OFF' && takenDown(i) && i.slot.finish > now ? (i.reasonText ?? 'Ya no cumple las reglas.') : null,
  current: action === 'OFF' || i.slot.start <= now,
  itemId: i.id,
  slotId: i.slotId,
  productId: i.slot.productId,
  productName: i.slot.product.name,
  publicationId: i.publicationId,
  externalId: i.publication.externalId,
  action,
  kind: i.slot.kind as SlotKind,
  layer: i.slot.layer,
  name: i.slot.name,
  price: num(i.price),
  discountPct: num(i.discountPct),
  marginPct: num(i.marginPct),
  capped: i.capped,
  stock: i.stock,
  attempts: i.attempts,
});

/**
 * Lo que toca hacer ahora: qué se prende y qué se apaga. force: las elegidas
 * que están por entrar van aunque todavía no sea su fecha.
 */
export async function dueActions(
  db: Db,
  args: { accountId: string; productIds?: string[]; itemIds?: string[]; force?: boolean; joinLeadDays: number; now?: Date },
): Promise<DueAction[]> {
  const now = args.now ?? new Date();
  const items = await loadItems(db, args);
  const deadlines = new Map<string, Date>();
  // Cuándo empieza cada campaña en el canal: si la franja empieza después, es que se quiso entrar más tarde.
  const campaignStart = new Map<string, Date>();
  const groups = [...new Set(items.filter((i) => i.slot.group && i.state === 'PLANNED').map((i) => i.slot.group!))];
  if (groups.length > 0) {
    const rows = await db.channelPromotionItem.findMany({ where: { group: { in: groups }, publicationId: { in: items.map((i) => i.publicationId) } }, select: { publicationId: true, group: true, deadline: true, start: true } });
    for (const r of rows) {
      if (r.deadline) deadlines.set(`${r.publicationId}:${r.group}`, r.deadline);
      if (r.start) campaignStart.set(`${r.publicationId}:${r.group}`, r.start);
    }
  }
  // Las campañas del canal que siguen corriendo después de que termina la franja: de esas hay que salir.
  const ended = items.filter((i) => i.slot.kind === 'CAMPAIGN' && i.slot.group && (i.state === 'ON' || i.state === 'SCHEDULED') && i.slot.finish <= now);
  const stillIn = new Set<string>();
  if (ended.length > 0) {
    const rows = await db.channelPromotionItem.findMany({
      where: { publicationId: { in: ended.map((i) => i.publicationId) }, group: { in: ended.map((i) => i.slot.group!) }, status: { in: ['active', 'scheduled'] }, canLeave: true, OR: [{ finish: null }, { finish: { gt: now } }] },
      select: { publicationId: true, group: true },
    });
    for (const r of rows) stillIn.add(`${r.publicationId}:${r.group}`);
  }
  const out: DueAction[] = [];
  const repriceGroup = new Map<string, string | null>();
  // El descuento propio que le toca ahora a cada publicación: si empieza uno, el que termina no hace falta apagarlo.
  // Uno que espera confirmación no cuenta: mientras nadie lo confirme no entra, y el anterior se apaga en su fecha.
  const ownStarting = new Set(items.filter((i) => i.slot.kind === 'OWN_DISCOUNT' && i.state === 'PLANNED' && !i.confirmNeeded && !i.slot.cancelled && i.slot.start <= now && i.slot.finish > now).map((i) => i.publicationId));
  for (const i of items) {
    const s = i.slot;
    if (i.state === 'PLANNED') {
      if (s.cancelled || s.finish <= now) continue;
      if (i.nextTryAt && i.nextTryAt > now && !args.force) continue;
      // Un descuento grande espera que una persona lo confirme: no se manda solo ni pidiéndolo.
      if (i.confirmNeeded) continue;
      // Una reserva espera la invitación del canal: todavía no hay a qué entrar.
      if (s.kind !== 'OWN_DISCOUNT' && !s.group) continue;
      let from = s.start;
      const begins = s.group ? campaignStart.get(`${i.publicationId}:${s.group}`) : undefined;
      // Si la franja empieza después que la campaña, se entra ese día y no antes.
      const late = begins !== undefined && s.start.getTime() > begins.getTime() + DAY / 2;
      if (s.kind !== 'OWN_DISCOUNT' && !late) {
        // A una campaña se entra unos días antes de que empiece, o antes de que venza la invitación.
        from = new Date(s.start.getTime() - args.joinLeadDays * DAY);
        const deadline = s.group ? deadlines.get(`${i.publicationId}:${s.group}`) : undefined;
        if (deadline && deadline.getTime() - DAY < from.getTime()) from = new Date(deadline.getTime() - DAY);
      }
      if (args.force || from <= now) out.push(actionOf(i, 'ON', now));
    } else if ((i.state === 'ON' || i.state === 'SCHEDULED') && i.repriceTo !== null && s.finish > now && !s.cancelled) {
      // Un evento en curso al que hay que cambiarle el precio. Uno grande espera que una persona lo confirme.
      if (i.confirmNeeded) continue;
      if (i.nextTryAt && i.nextTryAt > now && !args.force) continue;
      // La rentabilidad guardada es la del precio de antes: la del precio nuevo se calcula abajo.
      out.push({ ...actionOf(i, 'ON', now), current: true, reprice: true, price: num(i.repriceTo), repriceFrom: num(i.price), marginPct: null });
      repriceGroup.set(i.id, s.group);
    } else if (takenDown(i) && s.finish > now) {
      // Quedó bajo el piso, pasando el tope o con precio lleno: se saca del canal sin esperar a que termine la franja.
      if (i.nextTryAt && i.nextTryAt > now && !args.force) continue;
      if (ownStarting.has(i.publicationId)) continue;
      out.push(actionOf(i, 'OFF', now));
    } else if ((i.state === 'ON' || i.state === 'SCHEDULED') && s.finish <= now) {
      // Una salida que el canal rechazó espera su plazo antes de volver a pedirse.
      if (i.nextTryAt && i.nextTryAt > now && !args.force) continue;
      // Una campaña del canal termina sola, salvo que la franja termine antes que la campaña; el descuento propio y el por cantidad hay que sacarlos.
      if (s.kind === 'CAMPAIGN' && !stillIn.has(`${i.publicationId}:${s.group}`)) continue;
      if (s.kind === 'OWN_DISCOUNT' && ownStarting.has(i.publicationId)) continue;
      out.push(actionOf(i, 'OFF', now));
    }
  }
  // Un reajuste muestra lo que deja al precio nuevo, con el costo y el cargo de ahora: lo mismo que queda al mandarlo.
  const promos = new Map<string, ProductPromo | null>();
  for (const a of out) {
    if (!a.reprice || a.price === null) continue;
    if (!promos.has(a.productId)) promos.set(a.productId, await loadProductPromo(db, args.accountId, a.productId));
    const promo = promos.get(a.productId);
    const option = promo?.options.find((o) => o.publicationId === a.publicationId);
    const invite = promo?.campaigns.find((c) => c.group === repriceGroup.get(a.itemId) && c.publicationId === a.publicationId);
    const margin = option ? marginAt(option.eco, a.price, invite?.channelPct ?? null, invite?.listPrice ?? option.eco.listPrice) : null;
    a.marginPct = margin === null ? null : Math.round(margin * 100) / 100;
  }
  // Primero los picos: duran horas y son lo que más apura.
  // Después lo vigente hoy, y al final las campañas a las que se entra por adelantado.
  const rank = (a: DueAction) => (a.layer === 'PEAK' ? 0 : a.current ? 1 : 2);
  return out.sort((a, b) => rank(a) - rank(b));
}

async function log(db: Db, args: { accountId: string; publicationId: string; slotItemId: string; kind: 'ON' | 'OFF' | 'SKIP' | 'ERROR'; text: string; auto: boolean; userId: string | null; data?: object }) {
  await db.promotionLog.create({ data: { accountId: args.accountId, publicationId: args.publicationId, slotItemId: args.slotItemId, kind: args.kind, text: args.text, auto: args.auto, userId: args.userId, data: args.data } });
}

const pctText = (n: number | null) => (n === null ? '' : `${n.toLocaleString('es-AR')} %`);

/** Sube el descuento propio de una publicación: 0 lo saca. Devuelve el motivo si el canal no lo aceptó. */
async function pushOwnDiscount(db: Db, args: { accountId: string; publicationId: string; pct: number; userId: string | null; now: Date }): Promise<string | null> {
  const before = await db.publication.findUniqueOrThrow({ where: { id: args.publicationId }, select: { discount: true } });
  await db.publication.update({ where: { id: args.publicationId }, data: { discount: args.pct } });
  const undo = () => db.publication.update({ where: { id: args.publicationId }, data: { discount: before.discount } });
  try {
    // El descuento propio del almanaque lo maneja la app: va lo que decidió, aunque el canal muestre otro.
    const r = await pushDrafts(db, { accountId: args.accountId, publicationId: args.publicationId, fields: ['discount'], force: ['discount'], campaigns: false, sku: false, userId: args.userId, now: args.now });
    const rejected = r.rejected.find((x) => x.field === 'discount');
    if (rejected) {
      // Lo que no entró no queda dando vueltas en Por subir.
      await undo();
      return rejected.message;
    }
    return null;
  } catch (e) {
    await undo();
    if (e instanceof PushError || e instanceof ConnectError) return e.message;
    throw e;
  }
}

/** Manda una acción al canal. Devuelve el motivo si no se pudo. */
async function send(db: Db, a: DueAction, item: ItemRow, ctx: { accountId: string; userId: string | null; now: Date }): Promise<string | null> {
  try {
    if (a.kind === 'OWN_DISCOUNT') return await pushOwnDiscount(db, { ...ctx, publicationId: a.publicationId, pct: a.action === 'ON' ? (a.discountPct ?? 0) : 0 });
    if (a.kind === 'VOLUME') {
      const campaignId = (item.slot.group ?? '').split(':').slice(1).join(':');
      const r = await changeVolumeItems(db, { accountId: ctx.accountId, campaignId, publicationIds: [a.publicationId], join: a.action === 'ON', userId: ctx.userId });
      return r.failed[0]?.message ?? null;
    }
    if (!item.ref) return 'No se reconoce la campaña: hay que volver a leer las invitaciones del canal.';
    const r = await sendCampaignNow(db, {
      accountId: ctx.accountId,
      publicationId: a.publicationId,
      choice: { action: a.action === 'ON' ? 'join' : 'leave', ref: item.ref, name: a.name, kind: 'Campaña', price: a.price, stock: a.stock },
      userId: ctx.userId,
    });
    return r.ok ? null : r.error;
  } catch (e) {
    if (e instanceof CampaignError || e instanceof VolumeError || e instanceof ConnectError || e instanceof PushError) return e.message;
    throw e;
  }
}

export type ApplyResult = { done: AppliedAction[]; pending: number; due: number; ahead: number; transient: number; slow: string[]; skipped: { itemId: string; publicationId: string; externalId: string | null; name: string; why: string }[] };

/**
 * Hace lo que toca ahora, hasta budgetMs. auto: lo hace la app sola (queda
 * así en la bitácora). Antes de prender vuelve a decidir con el costo y las
 * invitaciones del momento.
 */
export async function applyDue(
  db: Db,
  args: { accountId: string; productIds?: string[]; itemIds?: string[]; force?: boolean; auto: boolean; userId: string | null; budgetMs: number; now?: Date },
): Promise<ApplyResult> {
  const now = args.now ?? new Date();
  const started = Date.now();
  const settings = await loadPromoSettings(db, args.accountId);
  const due = await dueActions(db, { ...args, joinLeadDays: settings.rules.timing.joinLeadDays, now });
  // due: lo vigente hoy. ahead: las campañas a las que se entra por adelantado. transient: fallas pasajeras del canal.
  const result: ApplyResult = { done: [], pending: 0, skipped: [], due: due.filter((d) => d.current).length, ahead: due.filter((d) => !d.current).length, transient: 0, slow: [] };
  const ctx = { accountId: args.accountId, userId: args.userId, now };
  // Por producto, en el orden en que tocan: varios productos a la vez, y dentro de cada uno, de a una.
  const groups = new Map<string, DueAction[]>();
  for (const a of due) groups.set(a.productId, [...(groups.get(a.productId) ?? []), a]);
  // Los productos con algo vigente van primero. Dentro de cada tanda el orden cambia en cada vuelta: un producto
  // que tarda o que el canal rechaza no deja siempre atrás a los mismos.
  const shuffled = <T,>(list: T[]) => list.map((v) => [Math.random(), v] as const).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
  const all = [...groups.values()];
  const urgent = (g: DueAction[]) => g.some((a) => a.layer === 'PEAK' || a.current);
  const queue = args.itemIds || args.productIds ? all : [...shuffled(all.filter(urgent)), ...shuffled(all.filter((g) => !urgent(g)))];
  let pause = PAUSE_MS;
  const late = () => Date.now() - started > args.budgetMs;

  const one = async (a: DueAction, promo: ProductPromo | null) => {
    const item = (await loadItems(db, { accountId: args.accountId, itemIds: [a.itemId] }))[0];
    if (!item) return;
    const act = actionOf(item, a.action, now);
    if (a.reprice) {
      // Sigue adentro de la campaña: solo se le cambia el precio, sin sacarla.
      if (item.repriceTo === null || item.confirmNeeded || (item.state !== 'ON' && item.state !== 'SCHEDULED')) return;
      const price = Number(item.repriceTo);
      const before = num(item.price);
      if (before !== null && price > before + 1) {
        // Adentro de una campaña el canal solo deja bajar el precio: uno más alto lo rechaza siempre. No se manda.
        const text = `No se mandó el reajuste de ${a.name} a ${formatPrice(price)}: es más alto que el precio que tiene adentro, ${formatPrice(before)}, y adentro de la campaña el canal solo deja bajarlo (PRICE_GT_CURRENT). Para subirlo, sale y vuelve a entrar: generate_promotion_plan con reajustar_eventos.`;
        await db.promotionSlotItem.update({ where: { id: item.id }, data: { repriceTo: null, lastError: text, nextTryAt: null } });
        await log(db, { ...ctx, publicationId: a.publicationId, slotItemId: item.id, kind: 'SKIP', text, auto: args.auto });
        result.skipped.push({ itemId: a.itemId, publicationId: a.publicationId, externalId: a.externalId, name: a.name, why: text });
        return;
      }
      await sleep(pause);
      let error: string | null;
      try {
        const r = item.ref ? await repriceCampaignNow(db, { accountId: args.accountId, publicationId: a.publicationId, ref: item.ref, name: a.name, price, userId: args.userId }) : { ok: false as const, error: 'No se reconoce la campaña: hay que volver a leer las invitaciones del canal.' };
        error = r.ok ? null : r.error;
      } catch (e) {
        if (e instanceof CampaignError || e instanceof ConnectError || e instanceof PushError) error = e.message;
        else throw e;
      }
      if (error !== null && TRANSIENT.test(error)) {
        pause = Math.min(pause * 2, MAX_PAUSE_MS);
        result.transient++;
        await db.promotionSlotItem.update({ where: { id: item.id }, data: { lastError: error, nextTryAt: new Date(now.getTime() + TRANSIENT_RETRY_MS) } });
        result.done.push({ ...act, reprice: true, price, repriceFrom: before, ok: false, message: error, state: item.state as ItemState });
        return;
      }
      pause = PAUSE_MS;
      if (error === null) {
        const option = promo?.options.find((o) => o.publicationId === a.publicationId);
        const invite = promo?.campaigns.find((c) => c.group === item.slot.group && c.publicationId === a.publicationId);
        const margin = option ? marginAt(option.eco, price, invite?.channelPct ?? null, invite?.listPrice ?? option.eco.listPrice) : null;
        await db.promotionSlotItem.update({ where: { id: item.id }, data: { price, marginPct: margin === null ? item.marginPct : Math.round(margin * 100) / 100, repriceTo: null, lastError: null, nextTryAt: null, capped: false, reasonText: null } });
        // La copia de la campaña queda con el precio nuevo hasta la próxima lectura del canal.
        if (item.slot.group) await db.channelPromotionItem.updateMany({ where: { publicationId: a.publicationId, group: item.slot.group }, data: { price } });
        await log(db, { ...ctx, publicationId: a.publicationId, slotItemId: item.id, kind: 'ON', text: `Se reajustó ${a.name}: el comprador pasa de pagar ${before === null ? 'el precio anterior' : formatPrice(before)} a ${formatPrice(price)}${margin === null ? '' : `, deja ${pctText(Math.round(margin * 100) / 100)}`}.`, auto: args.auto, data: { price, before } });
        result.done.push({ ...act, reprice: true, price, repriceFrom: before, marginPct: margin === null ? act.marginPct : Math.round(margin * 100) / 100, ok: true, message: null, state: item.state as ItemState });
        return;
      }
      // El canal no aceptó el cambio: sigue adentro al precio anterior, y no se insiste.
      await db.promotionSlotItem.update({ where: { id: item.id }, data: { repriceTo: null, lastError: error, nextTryAt: null } });
      await log(db, { ...ctx, publicationId: a.publicationId, slotItemId: item.id, kind: 'ERROR', text: `No se pudo reajustar ${a.name} a ${formatPrice(price)}: ${error} Sigue adentro al precio anterior.`, auto: args.auto });
      result.done.push({ ...act, reprice: true, price, repriceFrom: before, ok: false, message: error, state: item.state as ItemState });
      return;
    }
    if (a.action === 'ON' && item.state !== 'PLANNED') {
      // Al volver a mirar, quedó afuera o ya está en el canal.
      const inside = item.state === 'ON' || item.state === 'SCHEDULED';
      const why = inside ? 'Ya está en el canal.' : (item.reasonText ?? 'Al volver a mirar, quedó afuera.');
      result.skipped.push({ itemId: a.itemId, publicationId: a.publicationId, externalId: a.externalId, name: a.name, why });
      if (!inside) await log(db, { ...ctx, publicationId: a.publicationId, slotItemId: a.itemId, kind: 'SKIP', text: `${a.name}: no se prendió. ${why}`, auto: args.auto });
      return;
    }
    if (a.action === 'ON' && item.confirmNeeded) {
      // Al volver a mirar con el precio y el costo de ahora quedó un descuento grande: espera que una persona lo confirme.
      const why = 'Es un descuento grande y el producto no tiene tope: espera confirmación.';
      result.skipped.push({ itemId: a.itemId, publicationId: a.publicationId, externalId: a.externalId, name: a.name, why });
      await log(db, { ...ctx, publicationId: a.publicationId, slotItemId: a.itemId, kind: 'SKIP', text: `${a.name}: no se prendió. ${why}`, auto: args.auto });
      return;
    }
    if (a.action === 'ON' && !args.force) {
      // La toma esta corrida: si otra la está mandando en este momento, no se manda dos veces.
      const mine = await db.promotionSlotItem.updateMany({ where: { id: item.id, state: 'PLANNED', confirmNeeded: false, OR: [{ nextTryAt: null }, { nextTryAt: { lte: now } }] }, data: { nextTryAt: new Date(now.getTime() + CLAIM_MS) } });
      if (mine.count === 0) return;
    }
    // Entre pedido y pedido se espera un poco: muchos seguidos hacen que el canal empiece a fallar.
    await sleep(pause);
    const error = await send(db, act, item, ctx);
    if (error !== null && TRANSIENT.test(error)) {
      // Una falla pasajera del canal: no cuenta como intento, se frena un rato más y se prueba de nuevo en unos minutos.
      pause = Math.min(pause * 2, MAX_PAUSE_MS);
      result.transient++;
      await db.promotionSlotItem.update({ where: { id: item.id }, data: { lastError: error, nextTryAt: new Date(now.getTime() + TRANSIENT_RETRY_MS) } });
      await log(db, { ...ctx, publicationId: act.publicationId, slotItemId: item.id, kind: 'ERROR', text: `No se pudo ${act.action === 'ON' ? 'prender' : 'apagar'} ${act.kind === 'OWN_DISCOUNT' ? 'el descuento propio' : act.name}: el canal falló (${error}). Se vuelve a intentar en unos minutos.`, auto: args.auto });
      result.done.push({ ...act, ok: false, message: error, state: item.state as ItemState });
      return;
    }
    pause = PAUSE_MS;
    if (error !== null && act.action === 'ON' && act.kind === 'CAMPAIGN' && error.includes(LOW_DISCOUNT_TEXT)) {
      // El precio estaba dentro de la ventana que informó el canal y aun así pide más descuento: queda afuera, sin insistir.
      const why = `${promo?.channelName ?? 'El canal'} pide más descuento del que informa en su ventana de precios: queda afuera y no se vuelve a mandar.`;
      await db.promotionSlotItem.update({ where: { id: item.id }, data: { state: 'OUT', reason: 'REJECTED', reasonText: why, lastError: null, nextTryAt: null } });
      await log(db, { ...ctx, publicationId: act.publicationId, slotItemId: item.id, kind: 'SKIP', text: `${act.name}: no se prendió. ${why}`, auto: args.auto });
      result.skipped.push({ itemId: a.itemId, publicationId: a.publicationId, externalId: a.externalId, name: a.name, why });
      return;
    }
    const what = act.kind === 'OWN_DISCOUNT' ? `descuento propio de ${pctText(act.discountPct)}` : act.name;
    if (error === null) {
      // Lo que se sacó antes de tiempo por las reglas queda afuera con su motivo: si vuelve a cumplir, las reglas lo meten de nuevo.
      const early = act.action === 'OFF' && act.why !== null;
      const state: ItemState = early ? 'OUT' : act.action === 'OFF' ? 'ENDED' : act.kind === 'OWN_DISCOUNT' || item.slot.start <= now ? 'ON' : 'SCHEDULED';
      const from = item.slot.start > now ? item.slot.start : now;
      await db.promotionSlotItem.update({
        where: { id: item.id },
        data: act.action === 'ON' ? { state, appliedAt: now, attempts: item.attempts + 1, lastError: null, nextTryAt: null, measureAt: new Date(from.getTime() + settings.rules.timing.measureDays * DAY) } : { state, endedAt: now, lastError: null, nextTryAt: null, ...(early ? { appliedAt: null, attempts: 0 } : {}) },
      });
      // Un descuento propio nuevo reemplaza al que tenía esa publicación: el anterior queda terminado sin tocar el canal.
      if (act.action === 'ON' && act.kind === 'OWN_DISCOUNT') {
        await db.promotionSlotItem.updateMany({ where: { publicationId: act.publicationId, id: { not: item.id }, state: 'ON', slot: { kind: 'OWN_DISCOUNT' } }, data: { state: 'ENDED', endedAt: now } });
      }
      const detail = act.action === 'ON' ? `${act.price !== null ? `, el comprador paga ${formatPrice(act.price)}` : ''}${act.marginPct !== null ? `, deja ${pctText(act.marginPct)}` : ''}${act.capped ? ', al tope del canal' : ''}` : '';
      await log(db, { ...ctx, publicationId: act.publicationId, slotItemId: item.id, kind: act.action, text: `${act.action === 'ON' ? 'Se prendió' : 'Se apagó'} ${what}${detail}.${early ? ` ${act.why}` : ''}`, auto: args.auto, data: { price: act.price, discountPct: act.discountPct, marginPct: act.marginPct, capped: act.capped } });
      result.done.push({ ...act, ok: true, message: null, state });
      return;
    }
    // Un rechazo del canal que no es una falla pasajera es definitivo: no se reintenta. Al prender, queda como
    // "No se pudo" con el motivo hasta que cambie el precio o se rearme el almanaque. Al apagar sigue en el canal,
    // así que se vuelve a pedir recién al día siguiente.
    const attempts = item.attempts + 1;
    const gaveUp = act.action === 'ON';
    await db.promotionSlotItem.update({
      where: { id: item.id },
      data: {
        attempts,
        lastError: error,
        nextTryAt: gaveUp ? null : new Date(now.getTime() + LEAVE_RETRY_MS),
        ...(gaveUp ? { state: 'FAILED', reason: 'REJECTED', reasonText: error } : {}),
      },
    });
    await log(db, { ...ctx, publicationId: act.publicationId, slotItemId: item.id, kind: 'ERROR', text: `No se pudo ${act.action === 'ON' ? 'prender' : 'apagar'} ${what}: ${error}${gaveUp ? ' No se vuelve a mandar hasta que cambie el precio o se rearme el almanaque.' : ' Se vuelve a pedir mañana.'}`, auto: args.auto });
    result.done.push({ ...act, ok: false, message: error, state: gaveUp ? 'FAILED' : (item.state as ItemState) });
  };

  const worker = async () => {
    for (;;) {
      const actions = queue.shift();
      if (!actions) return;
      if (late()) {
        result.pending += actions.length;
        continue;
      }
      // Un producto que falla por algo inesperado no corta la vuelta: queda para la siguiente y siguen los demás.
      try {
        let promo: ProductPromo | null = null;
        let unread = new Set<string>();
        if (actions.some((a) => a.action === 'ON')) {
          const productId = actions[0].productId;
          const prepare = async () => {
            let loaded = await loadProductPromo(db, args.accountId, productId);
            if (!loaded) return null;
            // Antes de anotar en una campaña hace falta la ventana de precios del canal al día: lo que no entra en ella
            // no se manda. Se relee la de las publicaciones que no se leyeron en las últimas horas, y la de un intento
            // anterior que quedó dudoso, por si entró. Cada publicación por separado y todas a la vez.
            const joining = [...new Set(actions.filter((d) => d.action === 'ON' && d.kind === 'CAMPAIGN').map((d) => d.publicationId))];
            const seen = joining.length > 0 ? await db.channelPromotionItem.groupBy({ by: ['publicationId'], where: { publicationId: { in: joining } }, _min: { seenAt: true } }) : [];
            const fresh = new Set(seen.filter((r) => r._min.seenAt && now.getTime() - r._min.seenAt.getTime() < WINDOW_FRESH_MS).map((r) => r.publicationId));
            const retry = [...new Set([...joining.filter((id) => !fresh.has(id)), ...actions.filter((d) => d.attempts > 0).map((d) => d.publicationId)])];
            const read = new Set<string>();
            if (retry.length > 0) {
              // De a pocas a la vez, para no llenar de pedidos al canal, y con un tope de tiempo: un producto con muchas
              // publicaciones no se queda sin mandar lo demás por esperar la lectura de todas.
              let next = 0;
              const reading = Promise.all(
                Array.from({ length: Math.min(3, retry.length) }, async () => {
                  while (next < retry.length) {
                    const id = retry[next++];
                    // Si la lectura falla, se sigue con la ventana que ya estaba guardada.
                    await refreshPublications(db, { accountId: args.accountId, publicationIds: [id], now }).catch(() => null);
                    read.add(id);
                  }
                }),
              );
              await Promise.race([reading, sleep(REFRESH_CAP_MS)]);
              if (read.size > 0) loaded = (await loadProductPromo(db, args.accountId, productId)) ?? loaded;
            }
            await evaluateProduct(db, { promo: loaded, settings, now });
            // Las campañas de las publicaciones cuya ventana no se llegó a leer a tiempo quedan para la vuelta siguiente.
            return { loaded, unread: new Set(joining.filter((id) => !fresh.has(id) && !read.has(id))) };
          };
          // Si la preparación no entra en el tiempo, el producto queda para la vuelta siguiente: lo que ya leyó no se pierde.
          const waited = await Promise.race([prepare().then((v) => ({ v })), new Promise<null>((r) => setTimeout(() => r(null), Math.max(1_000, args.budgetMs - (Date.now() - started) + PREP_GRACE_MS)))]);
          if (waited === null) {
            result.slow.push(actions[0].productName);
            result.pending += actions.length;
            continue;
          }
          promo = waited.v?.loaded ?? null;
          unread = waited.v?.unread ?? unread;
        }
        for (const [index, a] of actions.entries()) {
          if (a.action === 'ON' && a.kind === 'CAMPAIGN' && unread.has(a.publicationId)) {
            result.pending++;
            continue;
          }
          if (late()) {
            result.pending += actions.length - index;
            break;
          }
          await one(a, promo);
        }
      } catch (e) {
        result.slow.push(`${actions[0].productName} (${e instanceof Error ? e.message.replace(/\s+/g, ' ').slice(0, 160) : 'error'})`);
        result.pending += actions.length;
        console.error('Promociones: un producto no se pudo trabajar en esta vuelta.', actions[0].productId, e instanceof Error ? e.message.slice(0, 300) : e);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(WORKERS, queue.length) }, worker));
  // Las campañas del canal que ya terminaron quedan como terminadas, sin tocar el canal.
  const leaving = (await dueActions(db, { accountId: args.accountId, joinLeadDays: settings.rules.timing.joinLeadDays, now })).filter((d) => d.action === 'OFF' && d.kind === 'CAMPAIGN').map((d) => d.itemId);
  await db.promotionSlotItem.updateMany({ where: { id: { notIn: leaving }, state: { in: ['ON', 'SCHEDULED'] }, slot: { accountId: args.accountId, kind: 'CAMPAIGN', finish: { lte: now } } }, data: { state: 'ENDED', endedAt: now } });
  // Las que nunca llegaron a entrar y ya pasó la fecha.
  await db.promotionSlotItem.updateMany({ where: { state: 'PLANNED', slot: { accountId: args.accountId, finish: { lte: now } } }, data: { state: 'OUT', reason: 'REJECTED', reasonText: 'Pasó la fecha sin que se prendiera.' } });
  return result;
}

/**
 * Saca a mano unas formas de cobro de una franja: si ya están en el canal,
 * las saca de ahí; si estaban por entrar, no entran. Quedan como sacadas a
 * mano y el almanaque no las vuelve a meter.
 */
export async function takeOut(db: Db, args: { accountId: string; itemIds: string[]; why?: string | null; userId: string | null; now?: Date; reevaluate?: boolean }): Promise<AppliedAction[]> {
  const now = args.now ?? new Date();
  const items = await loadItems(db, { accountId: args.accountId, itemIds: args.itemIds });
  const out: AppliedAction[] = [];
  const why = args.why?.trim().slice(0, 200);
  // reevaluate: no queda como decisión de una persona. Vuelve a entrar sola cuando el canal la invita y el precio de las reglas entra.
  const text = args.reevaluate ? `Sacada para volver a evaluarla${why ? `: ${why}` : ''}. Vuelve a entrar sola cuando el canal la invite y el precio de las reglas entre en lo que acepta.` : why ? `Sacada a mano: ${why}` : 'Sacada a mano.';
  for (const item of items) {
    if (args.reevaluate && (item.slot.group === null || item.slot.kind !== 'CAMPAIGN' || item.slot.source === 'MANUAL')) {
      out.push({ ...actionOf(item, 'OFF', now), ok: false, message: item.slot.source === 'MANUAL' ? 'Es de una franja puesta a mano: ahí decide la persona. Para que vuelva, volver_a_decidir.' : 'Sacar y volver a evaluar es para las campañas del canal.', state: item.state as ItemState });
      continue;
    }
    const act = actionOf(item, 'OFF', now);
    const inChannel = item.state === 'ON' || item.state === 'SCHEDULED';
    const error = inChannel ? await send(db, act, item, { accountId: args.accountId, userId: args.userId, now }) : null;
    if (error !== null) {
      await log(db, { accountId: args.accountId, publicationId: item.publicationId, slotItemId: item.id, kind: 'ERROR', text: `No se pudo sacar de ${act.name}: ${error}`, auto: false, userId: args.userId });
      out.push({ ...act, ok: false, message: error, state: item.state as ItemState });
      continue;
    }
    await db.promotionSlotItem.update({ where: { id: item.id }, data: { state: 'OUT', reason: args.reevaluate ? 'REEVALUATE' : 'MANUAL', reasonText: text, endedAt: inChannel ? now : null, nextTryAt: null, repriceTo: null, ...(args.reevaluate ? { lastError: null } : {}) } });
    await log(db, { accountId: args.accountId, publicationId: item.publicationId, slotItemId: item.id, kind: 'OFF', text: `${inChannel ? 'Se sacó' : 'No va a entrar'}: ${act.name}. ${text}`, auto: false, userId: args.userId });
    out.push({ ...act, ok: true, message: null, state: 'OUT' });
  }
  return out;
}

// Lo que quedó como rechazo al cambiar un descuento propio por otro, cuando en realidad había que reintentar.
// Y los que el canal rechazó por ser de 5 % justo: la app ya no manda menos de 5,01 %.
const SWAP_ERROR = /no candidates found|todav[ií]a no deja poner el descuento nuevo|Cambi[oó] tambi[eé]n en|MINIMUM_DISCOUNT_PERCENT|more than 5 Percent/i;

/** Los casilleros de descuento propio vigentes que quedaron en "no se pudo" por el cambio de un descuento por otro. */
export async function failedDiscountSwaps(db: Db, args: { accountId: string; now?: Date }): Promise<{ id: string; productId: string; product: string; externalId: string | null }[]> {
  const now = args.now ?? new Date();
  const items = await db.promotionSlotItem.findMany({
    where: { slot: { accountId: args.accountId, kind: 'OWN_DISCOUNT', cancelled: false, finish: { gt: now } }, OR: [{ state: 'FAILED' }, { state: 'OUT', reason: 'REJECTED' }] },
    select: { id: true, lastError: true, reasonText: true, publication: { select: { externalId: true } }, slot: { select: { productId: true, product: { select: { name: true } } } } },
  });
  return items
    .filter((i) => SWAP_ERROR.test(`${i.lastError ?? ''} ${i.reasonText ?? ''}`))
    .map((i) => ({ id: i.id, productId: i.slot.productId, product: i.slot.product.name, externalId: i.publication.externalId }));
}

/** Deshace lo sacado a mano o lo que no se pudo: vuelve a decidirse con las reglas. */
export async function putBack(db: Db, args: { accountId: string; itemIds: string[]; now?: Date }): Promise<number> {
  const now = args.now ?? new Date();
  const items = await loadItems(db, { accountId: args.accountId, itemIds: args.itemIds });
  const back = items.filter((i) => i.state === 'FAILED' || (i.state === 'OUT' && (i.reason === 'MANUAL' || i.reason === 'REJECTED' || i.reason === 'REEVALUATE')));
  if (back.length === 0) return 0;
  // En una franja armada a mano no deciden las reglas: vuelve a quedar por entrar con el precio que cargó la persona.
  const byHand = (i: ItemRow) => i.slot.source === 'MANUAL' && !i.slot.cancelled && i.slot.finish > now && (i.price !== null || i.slot.group === null);
  const clean = { reason: null, reasonText: null, attempts: 0, lastError: null, nextTryAt: null, appliedAt: null, endedAt: null };
  await db.promotionSlotItem.updateMany({ where: { id: { in: back.filter((i) => !byHand(i)).map((i) => i.id) } }, data: { state: 'OUT', ...clean } });
  await db.promotionSlotItem.updateMany({ where: { id: { in: back.filter(byHand).map((i) => i.id) } }, data: { state: 'PLANNED', ...clean } });
  const settings = await loadPromoSettings(db, args.accountId);
  for (const productId of new Set(back.map((i) => i.slot.productId))) {
    const promo = await loadProductPromo(db, args.accountId, productId);
    if (!promo) throw new PromoError('El producto no es de esta cuenta.');
    await evaluateProduct(db, { promo, settings, now });
  }
  return back.length;
}

/** Los descuentos grandes que esperan confirmación: los de esos productos, o todos los de la cuenta. */
export async function pendingConfirmations(db: Db, args: { accountId: string; productIds?: string[]; now?: Date }) {
  const now = args.now ?? new Date();
  const items = await db.promotionSlotItem.findMany({
    // Por entrar, o ya adentro de un evento con un precio nuevo por mandar.
    where: { confirmNeeded: true, OR: [{ state: 'PLANNED' }, { state: { in: ['ON', 'SCHEDULED'] }, repriceTo: { not: null } }], slot: { accountId: args.accountId, cancelled: false, finish: { gt: now }, ...(args.productIds ? { productId: { in: args.productIds } } : {}) } },
    orderBy: [{ slot: { start: 'asc' } }],
    select: { id: true, price: true, repriceTo: true, discountPct: true, marginPct: true, publication: { select: { externalId: true, price: true, channelCopy: { select: { price: true } } } }, slot: { select: { id: true, name: true, start: true, finish: true, productId: true, product: { select: { name: true } } } } },
  });
  return items.map((i) => {
    const list = Number(i.publication.channelCopy?.price ?? i.publication.price ?? 0);
    const price = i.repriceTo !== null ? Number(i.repriceTo) : i.price === null ? null : Number(i.price);
    return {
      itemId: i.id,
      productId: i.slot.productId,
      product: i.slot.product.name,
      slotId: i.slot.id,
      slot: i.slot.name,
      start: i.slot.start,
      finish: i.slot.finish,
      externalId: i.publication.externalId,
      listPrice: list > 0 ? list : null,
      price,
      discountPct: price !== null && list > 0 ? Math.round((1 - price / list) * 10_000) / 100 : null,
      marginPct: i.marginPct === null ? null : Number(i.marginPct),
    };
  });
}

/** Confirma esos descuentos grandes: quedan para que la app los mande en su fecha. */
/** seen: el precio que la persona vio de cada uno; si mientras tanto bajó, ese no se confirma y hay que mirarlo de nuevo. */
export async function confirmBigDiscounts(db: Db, args: { accountId: string; itemIds: string[]; productIds?: string[]; seen?: Record<string, number | null>; now?: Date }): Promise<number> {
  const pending = (await pendingConfirmations(db, { accountId: args.accountId, productIds: args.productIds, now: args.now }))
    .filter((p) => args.itemIds.includes(p.itemId))
    .filter((p) => {
      const seen = args.seen?.[p.itemId];
      return seen === undefined || seen === null || (p.price !== null && p.price >= seen);
    });
  for (const p of pending) await db.promotionSlotItem.update({ where: { id: p.itemId }, data: { confirmNeeded: false, confirmedPrice: p.price } });
  return pending.length;
}
