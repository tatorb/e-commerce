import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { decideCampaign, decideOwnDiscount, decideVolume, marginAt, type Decision, type OutReason } from '@/domain/promo/entry';
import { dealPrice } from '@/domain/promotions';
import { formatPrice } from '@/domain/money';
import { diffSlots, eventTargets, hasNoEnd, planSlots, type CalendarEvent, type ChannelCampaignInfo, type EventTier, type ExistingSlot, type Layer, type PlannedSlot, type SlotKind } from '@/domain/promo/plan';
import { competitorOverPct, layerFloor, type ClassifyRules } from '@/domain/promo/rules';
import { unitsLast90 } from '@/lib/sales/units';
import { loadProductPromo, type ProductPromo, type PromoOption, type StoredCampaign } from './product';
import { loadPromoSettings, PromoError, type PromoSettings } from './settings';
import { BIG_DISCOUNT_PCT, capPrice, discountOf } from '@/domain/promo/params';
import { settingsFor } from './params';
import type { Readjust } from './readjust';

// El almanaque de un producto en la base: arma las franjas de hoy en adelante
// con sus etiquetas, el calendario y las invitaciones del canal, y decide para
// cada forma de cobro si entra, a qué precio y con qué rentabilidad. Lo que ya
// empezó o se hizo en el canal no se toca. No sube nada: eso es de apply.ts.
// Recibe la base por parámetro para poder probarlo.

type Db = PrismaClient;

export const ITEM_STATES = ['PLANNED', 'SCHEDULED', 'ON', 'ENDED', 'OUT', 'FAILED'] as const;
export type ItemState = (typeof ITEM_STATES)[number];
export const ITEM_STATE_LABEL: Record<ItemState, string> = {
  PLANNED: 'Por entrar',
  SCHEDULED: 'Anotada',
  ON: 'Adentro',
  ENDED: 'Terminó',
  OUT: 'Afuera',
  FAILED: 'No se pudo',
};

const DAY = 86_400_000;

/** El primer momento del día en la hora de la cuenta. */
export function startOfDay(now: Date, timeZone: string): Date {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(now)
      .map((p) => [p.type, p.value]),
  );
  const elapsed = (Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second)) * 1000 + now.getMilliseconds();
  return new Date(now.getTime() - elapsed);
}

export async function loadEvents(db: Db, accountId: string, from: Date): Promise<CalendarEvent[]> {
  const rows = await db.promotionEvent.findMany({ where: { accountId, finish: { gt: from } }, orderBy: { start: 'asc' } });
  return rows.map((e) => ({ id: e.id, name: e.name, tier: e.tier as EventTier, start: e.start, finish: e.finish, match: e.match }));
}

/** Las campañas del canal que tocan a alguna forma de cobro del producto, una vez cada una. */
export function campaignInfos(campaigns: StoredCampaign[]): ChannelCampaignInfo[] {
  const byGroup = new Map<string, ChannelCampaignInfo>();
  for (const c of campaigns) {
    const prev = byGroup.get(c.group);
    if (!prev) byGroup.set(c.group, { group: c.group, type: c.type, name: c.name, start: c.start, finish: c.finish });
    else {
      // En una relámpago cada publicación tiene su horario: la franja va de la primera a la última.
      if (c.start && (!prev.start || c.start < prev.start)) prev.start = c.start;
      if (c.finish && (!prev.finish || c.finish > prev.finish)) prev.finish = c.finish;
    }
  }
  return [...byGroup.values()];
}

/**
 * Lo que deja quedar al margen sobre el competidor más barato que piden las reglas (por defecto, 10 % por encima)
 * y lo que deja hoy el precio publicado, medido en la forma sin cuotas.
 */
export function competitorMargins(promo: ProductPromo, classify: ClassifyRules): { competitorMarginPct: number | null; listMarginPct: number | null; competitorOverPct: number; fullPrice: boolean } {
  const over = competitorOverPct(classify, promo.brand);
  const fullPrice = promo.params.fullPrice.value;
  const flat = promo.options.find((o) => o.plan === 0 && o.eco.cost !== null && o.eco.listPrice !== null);
  if (!flat) return { competitorMarginPct: null, listMarginPct: null, competitorOverPct: over, fullPrice };
  return {
    competitorMarginPct: promo.competitor ? marginAt(flat.eco, Math.round(promo.competitor.price * (1 + over / 100))) : null,
    listMarginPct: marginAt(flat.eco, flat.eco.listPrice!),
    competitorOverPct: over,
    fullPrice,
  };
}

type SlotRow = Prisma.PromotionSlotGetPayload<{ include: { items: true } }>;

const lockedSlot = (s: SlotRow, now: Date) => s.start.getTime() <= now.getTime() || s.items.some((i) => i.appliedAt !== null);
const existingOf = (s: SlotRow, now: Date): ExistingSlot => ({
  id: s.id,
  layer: s.layer as Layer,
  kind: s.kind as SlotKind,
  group: s.group,
  eventId: s.eventId,
  start: s.start,
  finish: s.finish,
  source: s.source === 'MANUAL' ? 'MANUAL' : 'PLAN',
  cancelled: s.cancelled,
  locked: lockedSlot(s, now),
});

export type ItemDecision = {
  publicationId: string;
  state: ItemState;
  capped: boolean;
  reason: OutReason | null;
  reasonText: string | null;
  price: number | null;
  discountPct: number | null;
  marginPct: number | null;
  ref: string | null;
  stock: number | null;
  // Un descuento grande en un producto sin tope: no se manda sin que una persona lo confirme.
  big?: boolean;
};

const out = (o: PromoOption, reason: OutReason, text: string): ItemDecision => ({ publicationId: o.publicationId, state: 'OUT', capped: false, reason, reasonText: text, price: null, discountPct: null, marginPct: null, ref: null, stock: null });

/**
 * Qué pasa con una forma de cobro en una franja. Lo decidido a mano va
 * primero; después el control de stock, y recién después la rentabilidad.
 */
export function decideItem(args: {
  // layer: la capa de la franja, para saber qué piso le vale. Sin capa, el piso general.
  // strict: una campaña que no entra dejando menos que lo buscado.
  slot: { kind: SlotKind; group: string | null; targetMarginPct: number; layer?: Layer; strict?: boolean };
  option: PromoOption;
  promo: ProductPromo;
  settings: PromoSettings;
}): ItemDecision {
  const { slot, option: o, promo, settings } = args;
  const invite = slot.group ? (promo.campaigns.find((c) => c.group === slot.group && c.publicationId === o.publicationId) ?? null) : null;
  // El piso y el tope que valen para el producto: los suyos, los de su marca o los de la cuenta. Sobre ese piso
  // general, cada capa puede tener el suyo más alto: el pico puede quedar debajo del de la base y del de los eventos.
  const floor = slot.layer ? layerFloor(settings.rules.floors, slot.layer, promo.params.floorMarginPct.value).value : promo.params.floorMarginPct.value;
  const cap = promo.params.maxDiscountPct.value;
  const big = (d: Decision, state: ItemState) => {
    if (!d.in || cap !== null || state !== 'PLANNED') return false;
    const pct = discountOf(o.eco.listPrice, d.price);
    return pct !== null && pct > BIG_DISCOUNT_PCT;
  };
  const done = (d: Decision, extra: { ref?: string | null; stock?: number | null; state?: ItemState } = {}): ItemDecision =>
    d.in
      ? { publicationId: o.publicationId, state: extra.state ?? 'PLANNED', capped: d.capped, reason: null, reasonText: d.note, price: d.price, discountPct: d.discountPct, marginPct: d.marginPct, ref: extra.ref ?? null, stock: extra.stock ?? null, big: big(d, extra.state ?? 'PLANNED') }
      : { publicationId: o.publicationId, state: 'OUT', capped: false, reason: d.reason, reasonText: d.text, price: d.price, discountPct: null, marginPct: d.marginPct, ref: extra.ref ?? null, stock: null };
  // Lo que ya está en el canal sigue como está, lo haya hecho quien lo haya hecho.
  if (invite && invite.status !== 'invited') {
    const d = decideCampaign({ eco: o.eco, invite, targetMarginPct: slot.targetMarginPct, floorMarginPct: floor, maxDiscountPct: cap });
    return done(d, { ref: invite.ref, state: invite.status === 'active' ? 'ON' : 'SCHEDULED' });
  }
  if (o.excluded) return out(o, 'FORBIDDEN', o.excludedWhy ? `Decidido a mano que no entra: ${o.excludedWhy}` : 'Decidido a mano que no entra a ninguna oferta.');
  if (!o.externalId) return out(o, 'NOT_PUBLISHED', `Todavía no está publicada en ${promo.channelName}.`);
  if (o.held) return out(o, 'UNDER_REVIEW', `${promo.channelName} la está revisando o la frenó: no se le puede subir nada.`);
  if (o.status !== 'ACTIVE' && o.status !== 'PAUSED') return out(o, 'NOT_PUBLISHED', `No está activa en ${promo.channelName}.`);
  // Control de stock: con poco stock no se abre una oferta nueva.
  const stockMin = settings.rules.timing.stockMin;
  if (promo.tags.stockControl && o.stock !== null && o.stock <= stockMin) {
    return out(o, 'LOW_STOCK', `Tiene control de stock y quedan ${o.stock}: con ${stockMin} o menos no se abren ofertas nuevas.`);
  }
  if (slot.kind === 'OWN_DISCOUNT') {
    if (promo.params.fullPrice.value) return out(o, 'FULL_PRICE', 'Precio lleno: el producto no lleva descuento propio. Sigue en los eventos que no pasen el tope.');
    return done(decideOwnDiscount({ eco: o.eco, targetMarginPct: slot.targetMarginPct, floorMarginPct: floor, maxDiscountPct: cap }));
  }
  if (slot.kind === 'VOLUME') {
    if (!invite) return out(o, 'NOT_INVITED', 'El canal no la tiene como candidata en esta campaña por cantidad.');
    if (invite.sellerPct === null && invite.channelPct === null) return out(o, 'CHANNEL_ONLY', 'El canal no informa cuánto descuento lleva cada unidad en esta campaña.');
    return done(decideVolume({ eco: o.eco, effectivePct: (invite.sellerPct ?? 0) + (invite.channelPct ?? 0), channelPct: invite.channelPct, floorMarginPct: floor, targetMarginPct: slot.targetMarginPct, maxDiscountPct: cap }), { ref: invite.ref });
  }
  // Un pico (relámpago, oferta del día) tiene que mejorar lo que el comprador paga hoy con el descuento propio que ya tiene.
  const peak = invite?.type === 'LIGHTNING' || invite?.type === 'DOD';
  const today = peak ? o.buyerNow : null;
  const d = decideCampaign({ eco: o.eco, invite, targetMarginPct: slot.targetMarginPct, floorMarginPct: floor, below: today, maxDiscountPct: cap, strict: !peak && slot.layer === 'EVENT' && slot.strict === true });
  if (d.in && invite?.type === 'LIGHTNING') {
    // La relámpago reserva unidades: va lo mínimo que pide el canal, y solo si están.
    const reserve = invite.stockMin ?? 1;
    if (o.stock !== null && o.stock < reserve) return out(o, 'LOW_STOCK', `La oferta relámpago pide reservar ${reserve} y quedan ${o.stock}.`);
    return done(d, { ref: invite.ref, stock: reserve });
  }
  return done(d, { ref: invite?.ref ?? null });
}

const pctText = (n: number) => `${(Math.round(n * 100) / 100).toLocaleString('es-AR')} %`;

/** Los motivos por los que un descuento propio que ya está prendido se saca antes de que termine su franja. */
export const TAKE_DOWN_REASONS: OutReason[] = ['BELOW_FLOOR', 'OVER_CAP', 'FULL_PRICE'];

/**
 * Un descuento propio que ya está prendido, mirado con el precio, el costo y los parámetros de ahora: si quedó
 * dejando menos que el piso, pasando el tope de descuento, o el producto pasó a precio lleno, ya no vale. Null: sigue bien.
 */
export function runningOwnProblem(o: PromoOption, promo: ProductPromo, discountPct: number | null, floorPct: number = promo.params.floorMarginPct.value): { reason: OutReason; text: string } | null {
  if (promo.params.fullPrice.value) return { reason: 'FULL_PRICE', text: 'Precio lleno: el producto ya no lleva descuento propio. Se saca.' };
  const list = o.eco.listPrice;
  if (list === null || !(list > 0) || discountPct === null || !(discountPct > 0)) return null;
  const price = dealPrice(list, discountPct);
  const lowest = capPrice(list, promo.params.maxDiscountPct.value);
  if (lowest !== null && price < lowest) return { reason: 'OVER_CAP', text: `Con ${pctText(discountPct)} el comprador paga ${formatPrice(price)} y el tope de descuento de ${pctText(promo.params.maxDiscountPct.value!)} no deja bajar de ${formatPrice(lowest)}.` };
  const margin = marginAt(o.eco, price, null, list);
  const floor = floorPct;
  if (margin !== null && margin < floor) return { reason: 'BELOW_FLOOR', text: `Con el precio y el costo de ahora, el ${pctText(discountPct)} que está prendido deja ${pctText(margin)}: menos que el piso de ${pctText(floor)}.` };
  return null;
}

const sameNumber = (a: { toString(): string } | null, b: number | null) => (a === null || b === null ? a === null && b === null : Math.abs(Number(a.toString()) - b) < 0.005);

/** Lo que deja hoy una forma de cobro que está por entrar a una franja armada a mano, con su aviso. No cambia lo que cargó la persona. */
async function refreshManualItem(db: Db, args: { slot: SlotRow; item: SlotRow['items'][number]; promo: ProductPromo }): Promise<void> {
  const { slot, item, promo } = args;
  const o = promo.options.find((x) => x.publicationId === item.publicationId);
  if (!o) return;
  const invite = slot.group ? (promo.campaigns.find((c) => c.group === slot.group && c.publicationId === item.publicationId) ?? null) : null;
  const list = invite?.listPrice ?? o.eco.listPrice;
  const pct = item.discountPct === null ? null : Number(item.discountPct);
  // El descuento propio va en %: su precio sigue al precio publicado.
  const price = slot.kind === 'OWN_DISCOUNT' ? (list !== null && pct !== null ? dealPrice(list, pct) : null) : item.price === null ? null : Number(item.price);
  if (price === null || list === null) return;
  const margin = marginAt(o.eco, price, invite?.channelPct ?? null, list);
  const floor = promo.params.floorMarginPct.value;
  const lowest = capPrice(list, promo.params.maxDiscountPct.value);
  const warnings = [
    margin === null ? 'No tiene el costo cargado: no se sabe cuánto deja.' : margin < floor ? `Deja ${pctText(margin)}, menos que el piso de ${pctText(floor)}.` : null,
    lowest !== null && price < lowest ? `Supera el tope de descuento de ${pctText(promo.params.maxDiscountPct.value!)}: con el tope no bajaría de ${formatPrice(lowest)}.` : null,
  ].filter(Boolean);
  const text = warnings.length > 0 ? warnings.join(' ') : null;
  const rounded = margin === null ? null : Math.round(margin * 100) / 100;
  if (sameNumber(item.price, price) && sameNumber(item.marginPct, rounded) && item.reasonText === text) return;
  await db.promotionSlotItem.update({ where: { id: item.id }, data: { price, marginPct: rounded, reasonText: text } });
}

/** Guarda lo decidido para cada forma de cobro de una franja. Lo que ya se hizo en el canal o se sacó a mano no se pisa. */
export async function evaluateSlot(db: Db, args: { slot: SlotRow; promo: ProductPromo; settings: PromoSettings; now: Date; redecide?: boolean; reset?: boolean }): Promise<void> {
  const { slot, promo, settings, now } = args;
  // Una franja armada a mano lleva las publicaciones y los precios que eligió la persona: no se vuelve a decidir
  // con las reglas. Solo se mira si el canal ya la muestra adentro o anotada.
  if (!(args.redecide ?? slot.source !== 'MANUAL')) {
    for (const item of slot.items) {
      // Lo que está por entrar con el precio que cargó la persona: se guarda lo que deja con el costo de ahora y, si
      // quedó bajo el piso o pasando el tope, el aviso. No se frena: a mano decide la persona.
      if (item.state === 'PLANNED') await refreshManualItem(db, { slot, item, promo });
      if (!slot.group || item.state === 'ENDED' || item.state === 'OUT') continue;
      const invite = promo.campaigns.find((c) => c.group === slot.group && c.publicationId === item.publicationId);
      if (!invite) continue;
      const state: ItemState | null = invite.status === 'active' ? 'ON' : invite.status === 'scheduled' ? 'SCHEDULED' : null;
      if (state === null) {
        // Sigue invitada: se guarda cómo pedirla, que puede haber cambiado.
        if (item.ref !== invite.ref) await db.promotionSlotItem.update({ where: { id: item.id }, data: { ref: invite.ref } });
        continue;
      }
      if (item.state === state && item.ref === invite.ref) continue;
      await db.promotionSlotItem.update({
        where: { id: item.id },
        data: { state, ref: invite.ref, lastError: null, nextTryAt: null, ...(item.appliedAt ? {} : { appliedAt: now, measureAt: new Date(now.getTime() + settings.rules.timing.measureDays * DAY) }) },
      });
    }
    return;
  }
  for (const o of promo.options) {
    // Una finalizada o eliminada no lleva casillero.
    if (o.status === 'CLOSED' || o.status === 'DELETED') continue;
    const prev = slot.items.find((i) => i.publicationId === o.publicationId);
    if (prev && (prev.state === 'ENDED' || prev.reason === 'MANUAL')) continue;
    // Lo que el canal rechazó de forma definitiva queda afuera: no se vuelve a decidir en cada corrida. Solo al
    // rearmar el almanaque (reset), que es lo que pasa cuando cambia el precio o cuando alguien lo pide.
    const rejected = prev && ((prev.state === 'OUT' && prev.reason === 'REJECTED') || prev.state === 'FAILED');
    if (rejected && !args.reset) continue;
    const d = decideItem({ slot: { kind: slot.kind as SlotKind, group: slot.group, targetMarginPct: Number(slot.targetMarginPct), layer: slot.layer as Layer, strict: slot.strict }, option: o, promo, settings });
    // Sacada de la campaña para volver a evaluarla: espera a que el canal la invite de nuevo y a que el precio de las
    // reglas entre en lo que acepta. Ahí queda por entrar, y la manda la corrida. Mientras tanto, sigue afuera.
    if (prev && prev.state === 'OUT' && prev.reason === 'REEVALUATE') {
      const again = slot.group ? promo.campaigns.find((c) => c.group === slot.group && c.publicationId === o.publicationId) : undefined;
      if (!again || again.status !== 'invited') continue;
      if (d.state !== 'PLANNED') {
        const waiting = `Sacada para volver a evaluarla. Todavía no vuelve a entrar: ${d.reasonText ?? 'el precio de las reglas no entra en lo que acepta la campaña.'}`;
        if (prev.reasonText !== waiting) await db.promotionSlotItem.update({ where: { id: prev.id }, data: { reasonText: waiting } });
        continue;
      }
      await db.promotionSlotItem.update({
        where: { id: prev.id },
        data: { state: 'PLANNED', capped: d.capped, reason: null, reasonText: d.reasonText, price: d.price, discountPct: d.discountPct, marginPct: d.marginPct, ref: d.ref, stock: d.stock, confirmNeeded: Boolean(d.big) && !(prev.confirmedPrice != null && d.price !== null && d.price >= Number(prev.confirmedPrice)), repriceTo: null, appliedAt: null, endedAt: null, attempts: 0, lastError: null, nextTryAt: null, inviteMinPrice: again.minPrice, inviteMaxPrice: again.maxPrice },
      });
      continue;
    }
    // Un descuento propio que ya está prendido se vuelve a mirar con el precio, el costo y los parámetros de ahora.
    // Si quedó bajo el piso o pasando el tope, entra de nuevo con lo que dan las reglas; si las reglas ya no lo
    // llevan, queda marcado para sacarlo del canal en la próxima corrida.
    if (prev && prev.state === 'ON' && slot.kind === 'OWN_DISCOUNT' && promo.mode === 'AUTO') {
      const problem = runningOwnProblem(o, promo, prev.discountPct === null ? null : Number(prev.discountPct), layerFloor(settings.rules.floors, slot.layer as Layer, promo.params.floorMarginPct.value).value);
      if (problem === null) {
        if (prev.reason !== null && TAKE_DOWN_REASONS.includes(prev.reason as OutReason)) await db.promotionSlotItem.update({ where: { id: prev.id }, data: { reason: null, reasonText: null, nextTryAt: null } });
        continue;
      }
      if (d.state === 'PLANNED') {
        await db.promotionSlotItem.update({
          where: { id: prev.id },
          data: { state: 'PLANNED', capped: d.capped, reason: null, reasonText: d.reasonText, price: d.price, discountPct: d.discountPct, marginPct: d.marginPct, appliedAt: null, attempts: 0, lastError: null, nextTryAt: null, confirmNeeded: Boolean(d.big) && !(prev.confirmedPrice != null && d.price !== null && d.price >= Number(prev.confirmedPrice)) },
        });
      } else if (prev.reason !== problem.reason || prev.reasonText !== problem.text) {
        await db.promotionSlotItem.update({ where: { id: prev.id }, data: { reason: problem.reason, reasonText: problem.text, nextTryAt: null } });
      }
      continue;
    }
    const invited = slot.group ? promo.campaigns.find((c) => c.group === slot.group && c.publicationId === o.publicationId) : undefined;
    const window = invited && invited.status === 'invited' && (invited.minPrice !== null || invited.maxPrice !== null) ? { min: invited.minPrice, max: invited.maxPrice } : null;
    // Lo que la app ya mandó sigue como quedó, salvo que el canal ya lo muestre adentro o anotado.
    const applied = prev?.appliedAt != null;
    if (applied && d.state !== 'ON' && d.state !== 'SCHEDULED') continue;
    const inChannel = d.state === 'ON' || d.state === 'SCHEDULED';
    const data = {
      state: d.state,
      capped: d.capped,
      reason: d.reason,
      reasonText: d.reasonText,
      price: d.price,
      discountPct: d.discountPct,
      marginPct: d.marginPct,
      ref: d.ref,
      stock: d.stock,
      // Un descuento grande espera la confirmación de una persona, salvo que ya haya confirmado ese precio o uno más bajo.
      // Con un precio nuevo por mandar a un evento en curso, la confirmación que pide ese reajuste no se pisa.
      confirmNeeded: prev?.repriceTo != null ? prev.confirmNeeded : Boolean(d.big) && !(prev?.confirmedPrice != null && d.price !== null && d.price >= Number(prev.confirmedPrice)),
      // Al rearmar, lo rechazado arranca de cero.
      ...(rejected ? { attempts: 0, lastError: null, nextTryAt: null } : {}),
      // Si ya estaba en el canal sin que la app lo mandara, cuenta desde que se vio.
      ...(inChannel && !applied ? { appliedAt: now, measureAt: new Date(now.getTime() + settings.rules.timing.measureDays * DAY) } : {}),
      // El rango de precios de la invitación se guarda: una vez adentro el canal deja de informarlo, y hace falta
      // para reajustar el precio del evento en curso.
      ...(window && !(prev && sameNumber(prev.inviteMinPrice, window.min) && sameNumber(prev.inviteMaxPrice, window.max)) ? { inviteMinPrice: window.min, inviteMaxPrice: window.max } : {}),
    };
    if (prev) {
      // Si quedó decidido igual que antes no se escribe nada: un producto con muchas publicaciones y muchas franjas
      // son cientos de casilleros, y volver a guardarlos todos en cada vuelta lo dejaba sin tiempo para mandar.
      const same =
        !rejected &&
        !('appliedAt' in data) &&
        !('inviteMinPrice' in data) &&
        prev.state === data.state &&
        prev.capped === data.capped &&
        prev.reason === data.reason &&
        prev.reasonText === data.reasonText &&
        prev.ref === data.ref &&
        prev.stock === data.stock &&
        prev.confirmNeeded === data.confirmNeeded &&
        sameNumber(prev.price, data.price) &&
        sameNumber(prev.discountPct, data.discountPct) &&
        sameNumber(prev.marginPct, data.marginPct);
      if (!same) await db.promotionSlotItem.update({ where: { id: prev.id }, data });
    }
    else await db.promotionSlotItem.create({ data: { slotId: slot.id, publicationId: o.publicationId, ...data } });
  }
}

export type PlanResult = {
  productId: string;
  name: string;
  // Sin ciclo de vida no hay almanaque.
  skipped: string | null;
  created: number;
  updated: number;
  // De las cambiadas, las que cambian de rentabilidad buscada: las que mueven el precio.
  repriced: number;
  removed: number;
  slots: number;
  // Si se cortó la franja base en curso para que la rentabilidad nueva valga desde ahora.
  restarted: boolean;
  // Con readjustEvents: las formas de cobro adentro de un evento en curso, con el precio de antes y el de después.
  readjust?: Readjust[];
};

/**
 * Arma o rearma el almanaque de un producto, de hoy en adelante, y decide
 * cada forma de cobro en cada franja vigente. preview: solo cuenta lo que
 * cambiaría, sin guardar.
 */
export async function generatePlan(db: Db, args: { accountId: string; productId: string; now?: Date; preview?: boolean; restartBase?: boolean; readjustEvents?: boolean }): Promise<PlanResult> {
  const now = args.now ?? new Date();
  const account = await db.account.findUnique({ where: { id: args.accountId }, select: { timezone: true } });
  if (!account) throw new PromoError('La cuenta no existe.');
  const promo = await loadProductPromo(db, args.accountId, args.productId);
  if (!promo) throw new PromoError('El producto no es de esta cuenta.');
  // La rentabilidad saludable y el piso que valen para este producto.
  const settings = settingsFor(await loadPromoSettings(db, args.accountId), promo.params);
  const today = startOfDay(now, account.timezone);
  const result: PlanResult = { productId: promo.productId, name: promo.name, skipped: null, created: 0, updated: 0, repriced: 0, removed: 0, slots: 0, restarted: false };
  const rows = await db.promotionSlot.findMany({ where: { productId: promo.productId, finish: { gt: now } }, include: { items: true } });
  const existing = rows.map((s) => existingOf(s, now));
  let planned: PlannedSlot[] = [];
  // Lo que busca hoy cada campaña del canal, también las que ya empezaron.
  let targets: ReturnType<typeof eventTargets> | undefined;
  if (promo.mode !== 'AUTO') result.skipped = 'Está en Manual: su almanaque lo arma una persona. Para que lo armen las reglas, pasalo a Automático.';
  else if (promo.tags.lifecycle === null) result.skipped = 'Todavía no tiene ciclo de vida: sin esa etiqueta no se arma el almanaque.';
  else if (promo.options.length === 0) result.skipped = 'No tiene publicaciones en el canal.';
  else {
    const sold = await unitsLast90(db, promo.options.map((o) => o.publicationId), now);
    const base = {
      today,
      tags: promo.tags,
      rules: settings.rules,
      thresholds: settings.thresholds,
      events: await loadEvents(db, args.accountId, today),
      campaigns: campaignInfos(promo.campaigns),
      hasSales: [...sold.values()].some((n) => n > 0),
      ...competitorMargins(promo, settings.rules.classify),
    };
    planned = planSlots({ ...base, existing });
    targets = eventTargets(base);
    if (args.restartBase) {
      // La base en curso que armó el almanaque: si con las reglas de ahora le toca otra rentabilidad, se corta acá y
      // la que sigue empieza ahora. El descuento del canal no se apaga: la nueva lo reemplaza al prenderse.
      const running = rows.filter((s) => s.layer === 'BASE' && s.kind === 'OWN_DISCOUNT' && s.source !== 'MANUAL' && !s.cancelled && !hasNoEnd(s.finish) && s.start.getTime() <= now.getTime() && now.getTime() > today.getTime());
      if (running.length > 0) {
        const cut = existing.map((e) => (running.some((r) => r.id === e.id) ? { ...e, finish: now } : e));
        const again = planSlots({ ...base, existing: cut });
        const next = again.filter((s) => s.layer === 'BASE' && s.kind === 'OWN_DISCOUNT').sort((x, y) => x.start.getTime() - y.start.getTime())[0];
        if (next && next.start.getTime() <= now.getTime() && running.some((r) => Number(r.targetMarginPct) !== next.targetMarginPct)) {
          planned = again;
          result.restarted = true;
          if (!args.preview) await db.promotionSlot.updateMany({ where: { id: { in: running.map((r) => r.id) } }, data: { finish: now } });
        }
      }
    }
  }
  // En Manual el almanaque es de la persona: rearmar no crea ni saca nada.
  if (promo.mode !== 'AUTO') return result;
  const diff = diffSlots(existing, planned);
  result.created = diff.create.length;
  result.removed = diff.remove.length;
  result.updated = diff.update.filter((u) => {
    const old = rows.find((r) => r.id === u.id)!;
    return old.start.getTime() !== u.slot.start.getTime() || old.finish.getTime() !== u.slot.finish.getTime() || Number(old.targetMarginPct) !== u.slot.targetMarginPct || old.name !== u.slot.name;
  }).length;
  result.repriced = diff.update.filter((u) => Number(rows.find((r) => r.id === u.id)!.targetMarginPct) !== u.slot.targetMarginPct).length;
  result.slots = existing.length - diff.remove.length + diff.create.length;
  // Los eventos en curso que con las reglas de ahora tendrían otro precio: solo se cuentan.
  const readjust = async (preview: boolean) => {
    if (!args.readjustEvents) return;
    const { readjustEvents } = await import('./readjust');
    result.readjust = await readjustEvents(db, { accountId: args.accountId, productId: promo.productId, preview, now, targets });
  };
  if (args.preview) {
    await readjust(true);
    return result;
  }

  if (diff.remove.length > 0) await db.promotionSlot.deleteMany({ where: { id: { in: diff.remove } } });
  const fields = (s: PlannedSlot) => ({ layer: s.layer, kind: s.kind, group: s.group, name: s.name, eventId: s.eventId, start: s.start, finish: s.finish, targetMarginPct: s.targetMarginPct, targetWhy: s.why ?? null, strict: s.strict ?? false });
  // Las campañas que ya empezaron no se rearman, pero lo que buscan sigue a la base de ahora: vale para las formas de
  // cobro que todavía no entraron. Las que ya están adentro no se mueven solas: eso es del reajuste de eventos.
  for (const r of rows) {
    const t = r.group ? targets?.get(r.group) : undefined;
    if (!t || r.layer !== 'EVENT' || r.kind !== 'CAMPAIGN' || r.source === 'MANUAL' || r.cancelled || diff.remove.includes(r.id) || diff.update.some((u) => u.id === r.id)) continue;
    if (Number(r.targetMarginPct) !== t.targetMarginPct || r.targetWhy !== t.why || r.strict !== t.strict) await db.promotionSlot.update({ where: { id: r.id }, data: { targetMarginPct: t.targetMarginPct, targetWhy: t.why, strict: t.strict } });
  }
  for (const u of diff.update) await db.promotionSlot.update({ where: { id: u.id }, data: fields(u.slot) });
  for (const s of diff.create) await db.promotionSlot.create({ data: { accountId: args.accountId, productId: promo.productId, ...fields(s) } });
  await db.productPromotion.upsert({ where: { productId: promo.productId }, create: { productId: promo.productId, plannedAt: now }, update: { plannedAt: now, replanAt: null } });
  await evaluateProduct(db, { promo, settings, now, reset: true });
  // Con el almanaque ya armado: a los eventos en curso que cambian les queda anotado el precio nuevo, para la corrida.
  await readjust(false);
  return result;
}

/** Vuelve a decidir cada forma de cobro en las franjas vigentes de un producto, con el costo y las invitaciones de ahora. */
export async function evaluateProduct(db: Db, args: { promo: ProductPromo; settings: PromoSettings; now: Date; reset?: boolean }): Promise<void> {
  // Las reservas que ya tienen su campaña en el canal pasan a ser de esa campaña.
  const { bindReservations } = await import('./enroll');
  await bindReservations(db, { accountId: args.promo.accountId, promo: args.promo, now: args.now });
  const slots = await db.promotionSlot.findMany({ where: { productId: args.promo.productId, cancelled: false, finish: { gt: args.now } }, include: { items: true } });
  for (const slot of slots) await evaluateSlot(db, { slot, ...args });
}

/**
 * Rearma el almanaque de los productos en Automático que quedaron por rearmar: se les guardó un precio después del
 * último armado, cambió su precio en el canal, o cambiaron los parámetros de su marca. Sus casilleros quedan decididos
 * con lo nuevo, listos para la próxima corrida. productIds: solo esos. Un producto que falla no frena a los demás:
 * queda anotado en failed y se vuelve a probar en el próximo armado general.
 */
export async function replanChangedPrices(db: Db, args: { accountId: string; productIds?: string[]; now?: Date; limit?: number; budgetMs?: number; failed?: string[] }): Promise<number> {
  const now = args.now ?? new Date();
  const started = Date.now();
  const rows = await db.$queryRaw<{ productId: string }[]>`
    SELECT pp."productId"
    FROM product_promotions pp
    JOIN products pr ON pr.id = pp."productId"
    WHERE pr."accountId" = ${args.accountId} AND pp.mode = 'AUTO' AND pp.lifecycle IS NOT NULL AND pp."plannedAt" IS NOT NULL
      AND (
        pp."replanAt" IS NOT NULL
        OR EXISTS (
          SELECT 1 FROM price_decisions d JOIN publications pu ON pu.id = d."publicationId"
          WHERE pu."productId" = pp."productId" AND d."decidedAt" > pp."plannedAt"
        )
      )
    ORDER BY pp."replanAt" ASC NULLS LAST
    LIMIT ${args.productIds ? 5000 : (args.limit ?? 50)}`;
  const ids = rows.map((r) => r.productId).filter((id) => !args.productIds || args.productIds.includes(id));
  let done = 0;
  for (const productId of ids) {
    // Lo que no entra en el tiempo lo rearma la vuelta siguiente.
    if (args.budgetMs !== undefined && Date.now() - started > args.budgetMs) break;
    try {
      await generatePlan(db, { accountId: args.accountId, productId, now });
      done++;
    } catch (e) {
      // No se queda reintentando el mismo en cada vuelta: se da por visto hasta el próximo armado general.
      console.error('Promociones: no se pudo rearmar un almanaque.', productId, e instanceof Error ? e.message.slice(0, 300) : e);
      await db.productPromotion.updateMany({ where: { productId }, data: { plannedAt: now, replanAt: null } });
      args.failed?.push(productId);
    }
  }
  return done;
}
