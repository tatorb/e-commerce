import type { PrismaClient } from '@/generated/prisma/client';
import { formatPrice } from '@/domain/money';
import { decideCampaign, marginAt, OWN_DISCOUNT_RANGE, priceForMargin } from '@/domain/promo/entry';
import { BIG_DISCOUNT_PCT, capPrice, discountOf } from '@/domain/promo/params';
import { targetMargin, type TargetWhy } from '@/domain/promo/plan';
import { layerFloor } from '@/domain/promo/rules';
import { canRepriceCampaign } from '@/lib/channel-campaigns';
import { settingsFor } from './params';
import { loadProductPromo } from './product';
import { loadPromoSettings, PromoError } from './settings';

// Reajustar los eventos en curso: las campañas del canal en las que una forma
// de cobro ya está adentro y que, con el piso de la capa, el tope, el costo y
// las reglas de ahora, tendrían otro precio. Solo calcula y deja anotado el
// precio nuevo: lo manda la próxima corrida. Solo en las campañas donde el
// canal deja cambiar el precio sin salir; las demás no se tocan y se dice por
// qué. Adentro de una campaña el canal solo deja bajar el precio: si el de las
// reglas es más alto, la forma de cobro sale para volver a evaluarla y vuelve a
// entrar sola, al precio de las reglas, cuando el canal la invita de nuevo.
// Recibe la base por parámetro para poder probarlo.

type Db = PrismaClient;

export type Readjust = {
  itemId: string;
  slotId: string;
  slot: string;
  publicationId: string;
  externalId: string | null;
  // El tipo de campaña, como lo llama el canal.
  type: string;
  kind: string;
  // change: se le cambia el precio; same: ya está en el precio que toca; untouched: no se toca, con el motivo;
  // leave: el precio que toca es más alto y adentro de la campaña el canal solo deja bajarlo: sale para volver a entrar.
  result: 'change' | 'same' | 'untouched' | 'leave';
  // Con leave y sin preview: si se pudo sacar del canal, y si no, por qué.
  left?: { ok: boolean; message: string | null };
  why: string | null;
  before: { price: number | null; marginPct: number | null };
  after: { price: number; marginPct: number } | null;
  // Un descuento grande sin tope: no se manda hasta que una persona lo confirme.
  confirm: boolean;
  // De dónde sale el rango de precios que acepta el canal: lo informa ahora, lo informó en la invitación de esta
  // publicación, se tomó de otra publicación del producto en la misma campaña, o no hay ninguno.
  range: 'canal' | 'invitación' | 'familia' | 'sin rango';
  // La rentabilidad que busca la campaña con las reglas de ahora, y de dónde sale.
  sought: { marginPct: number; why: TargetWhy | null };
};

const round2 = (n: number) => Math.round(n * 100) / 100;
/** El canal rechazó un cambio de precio adentro de una campaña por ser más alto que el que ya tenía. */
export const RISE_REFUSED = /PRICE_GT_CURRENT|greater than actual offer/i;
const pct = (n: number) => `${round2(n).toLocaleString('es-AR')} %`;

/**
 * Las formas de cobro del producto que están adentro de un evento en curso, con el precio que tienen y el que les
 * toca ahora. preview: solo las devuelve. Sin preview, a las que cambian les deja anotado el precio nuevo para que lo
 * mande la corrida, y la franja queda con la rentabilidad de ahora. No toca los picos, ni lo armado o decidido a
 * mano, ni los productos en Manual.
 */
export async function readjustEvents(db: Db, args: { accountId: string; productId: string; preview?: boolean; now?: Date; userId?: string | null; targets?: Map<string, { targetMarginPct: number; why: TargetWhy; strict: boolean }> }): Promise<Readjust[]> {
  const now = args.now ?? new Date();
  const promo = await loadProductPromo(db, args.accountId, args.productId);
  if (!promo) throw new PromoError('El producto no es de esta cuenta.');
  if (promo.mode !== 'AUTO') return [];
  const settings = settingsFor(await loadPromoSettings(db, args.accountId), promo.params);
  const general = promo.params.floorMarginPct.value;
  const floor = layerFloor(settings.rules.floors, 'EVENT', general).value;
  const cap = promo.params.maxDiscountPct.value;
  const recipe = promo.tags.lifecycle ? settings.rules.recipes[promo.tags.lifecycle] : null;
  const slots = await db.promotionSlot.findMany({
    where: { productId: promo.productId, layer: 'EVENT', kind: 'CAMPAIGN', group: { not: null }, cancelled: false, source: 'PLAN', start: { lte: now }, finish: { gt: now } },
    include: { items: { include: { publication: { select: { externalId: true, store: { select: { channel: { select: { kind: true } } } } } } } } },
  });
  const out: Readjust[] = [];
  // Las que salen para subir de precio: se sacan al final, todas juntas.
  const leaving: string[] = [];
  const leaveWhy = (price: number, priceNow: number) =>
    `El precio de las reglas, ${formatPrice(price)}, es más alto que el que tiene adentro, ${formatPrice(priceNow)}, y adentro de la campaña ${promo.channelName} solo deja bajarlo`;
  for (const slot of slots) {
    // La rentabilidad que busca el evento con las reglas de ahora, nunca debajo de su piso.
    // Lo que busca la base del producto si es más que la rentabilidad de los eventos. Una que ya está adentro no
    // sale por eso: va a lo más alto que acepte la campaña.
    const fresh = slot.group ? args.targets?.get(slot.group) : undefined;
    const why: TargetWhy | null = fresh ? fresh.why : ((slot.targetWhy as TargetWhy | null) ?? null);
    const target = fresh ? Math.max(floor, fresh.targetMarginPct) : slot.targetWhy ? Math.max(floor, Number(slot.targetMarginPct)) : recipe ? targetMargin(recipe.eventMarginPct, settings.thresholds, 0, floor) : Math.max(floor, Number(slot.targetMarginPct));
    let changes = false;
    for (const item of slot.items) {
      // Solo las que ya están adentro, y no lo sacado ni lo cargado a mano.
      if ((item.state !== 'ON' && item.state !== 'SCHEDULED') || item.fixed || item.reason === 'MANUAL') continue;
      const o = promo.options.find((x) => x.publicationId === item.publicationId);
      const row = promo.campaigns.find((c) => c.group === slot.group && c.publicationId === item.publicationId);
      if (!o || !row) continue;
      const list = row.listPrice ?? o.eco.listPrice;
      const priceNow = row.price ?? (item.price === null ? null : Number(item.price));
      const marginNow = priceNow === null ? null : marginAt(o.eco, priceNow, row.channelPct, list);
      // El rango de precios que acepta el canal. Adentro de la campaña deja de informarlo: se busca el de la
      // invitación de esta publicación y, si no, el de otra publicación del producto en la misma campaña, en
      // proporción a su precio publicado.
      let window: { min: number | null; max: number | null } | null = row.minPrice !== null || row.maxPrice !== null ? { min: row.minPrice, max: row.maxPrice } : null;
      let range: Readjust['range'] = window ? 'canal' : 'sin rango';
      if (!window && (item.inviteMinPrice !== null || item.inviteMaxPrice !== null)) {
        window = { min: item.inviteMinPrice === null ? null : Number(item.inviteMinPrice), max: item.inviteMaxPrice === null ? null : Number(item.inviteMaxPrice) };
        range = 'invitación';
      }
      if (!window && list !== null && list > 0) {
        const scaled = (min: number | null, max: number | null, theirList: number | null) =>
          theirList !== null && theirList > 0 ? { min: min === null ? null : Math.ceil((min / theirList) * list), max: max === null ? null : Math.floor((max / theirList) * list) } : null;
        for (const other of slot.items) {
          if (other.id === item.id) continue;
          const theirs = promo.campaigns.find((c) => c.group === slot.group && c.publicationId === other.publicationId);
          const theirList = theirs?.listPrice ?? promo.options.find((x) => x.publicationId === other.publicationId)?.eco.listPrice ?? null;
          const found =
            theirs && (theirs.minPrice !== null || theirs.maxPrice !== null)
              ? scaled(theirs.minPrice, theirs.maxPrice, theirList)
              : other.inviteMinPrice !== null || other.inviteMaxPrice !== null
                ? scaled(other.inviteMinPrice === null ? null : Number(other.inviteMinPrice), other.inviteMaxPrice === null ? null : Number(other.inviteMaxPrice), theirList)
                : null;
          if (found) {
            window = found;
            range = 'familia';
            break;
          }
        }
      }
      const base = { itemId: item.id, slotId: slot.id, slot: slot.name, publicationId: item.publicationId, externalId: item.publication.externalId, type: row.type, kind: row.kind, before: { price: priceNow, marginPct: marginNow === null ? null : round2(marginNow) }, confirm: false, range, sought: { marginPct: target, why } };
      const under = marginNow !== null && marginNow < floor ? ` Hoy deja ${pct(marginNow)}, menos que el piso de ${pct(floor)} de los eventos: si no la querés ahí, sacala a mano.` : '';
      if (!canRepriceCampaign(item.publication.store.channel.kind, row.ref)) {
        out.push({ ...base, result: 'untouched', after: null, why: `${row.kind}: en este tipo de campaña ${promo.channelName} no deja cambiar el precio de una publicación que ya participa (el precio lo pone el canal). No se toca.${under}` });
        continue;
      }
      if (!window) {
        // Sin ningún rango: solo se sube el precio para el comprador, nunca se baja a ciegas, y dejando por lo menos
        // el descuento mínimo que pide el canal. Se manda igual y, si el canal lo rechaza, sigue como estaba.
        const wanted = priceNow === null || list === null ? null : priceForMargin(o.eco, Math.max(target, floor), row.channelPct, list);
        const price = wanted === null ? null : Math.max(wanted, capPrice(list, cap) ?? 0);
        if (price === null || priceNow === null) {
          out.push({ ...base, result: 'untouched', after: null, why: `${promo.channelName} no informa entre qué precios acepta y falta el costo o el precio para calcular el nuevo. No se toca.${under}` });
          continue;
        }
        // El canal ya rechazó un precio por ser más alto que el de adentro: el que tiene allá es más bajo que el que conoce la app.
        const refused = RISE_REFUSED.test(item.lastError ?? '');
        if (Math.abs(price - priceNow) < 1 && !refused) {
          out.push({ ...base, result: 'same', after: null, why: null });
          continue;
        }
        if (price < priceNow && !refused) {
          out.push({ ...base, result: 'untouched', after: null, why: `El reajuste bajaría el precio para el comprador y ${promo.channelName} no informa entre qué precios acepta: sin conocer el rango no se baja. No se toca.` });
          continue;
        }
        const discount = discountOf(list, price);
        if (discount === null || discount < OWN_DISCOUNT_RANGE.min) {
          out.push({ ...base, result: 'untouched', after: null, why: `Al precio que toca quedaría con ${discount === null ? 'menos' : pct(discount)} de descuento sobre el precio publicado, menos del ${pct(OWN_DISCOUNT_RANGE.min)} que pide una campaña, y ${promo.channelName} no informa el rango. No se manda.${under}` });
          continue;
        }
        const margin = marginAt(o.eco, price, row.channelPct, list);
        // Sube: adentro de la campaña el canal no lo acepta. Sale y vuelve a entrar al precio de las reglas.
        out.push({ ...base, result: 'leave', after: { price, marginPct: margin === null ? 0 : round2(margin) }, why: `${leaveWhy(price, priceNow)}: sale de la campaña y vuelve a entrar sola, al precio de las reglas, cuando ${promo.channelName} la invite de nuevo.` });
        if (!args.preview) {
          leaving.push(item.id);
          changes = true;
        }
        continue;
      }
      // Como si la invitaran de nuevo: el precio que deja la rentabilidad del evento, dentro de lo que acepta el canal.
      const d = decideCampaign({ eco: o.eco, invite: { ...row, minPrice: window.min, maxPrice: window.max, status: 'invited', join: 'price' }, targetMarginPct: target, floorMarginPct: floor, maxDiscountPct: cap });
      if (!d.in) {
        out.push({ ...base, result: 'untouched', after: null, why: `No hay un precio que la deje en regla: ${d.text} Sigue adentro como está: la app no la saca sola.` });
        continue;
      }
      const refusedRise = RISE_REFUSED.test(item.lastError ?? '');
      if (priceNow !== null && Math.abs(d.price - priceNow) < 1 && !refusedRise) {
        out.push({ ...base, result: 'same', after: null, why: null });
        continue;
      }
      if (priceNow !== null && (d.price > priceNow || refusedRise)) {
        // Sube: adentro de la campaña el canal no lo acepta. Sale y vuelve a entrar al precio de las reglas.
        out.push({ ...base, result: 'leave', after: { price: d.price, marginPct: d.marginPct }, why: `${leaveWhy(d.price, priceNow)}: sale de la campaña y vuelve a entrar sola, al precio de las reglas, cuando ${promo.channelName} la invite de nuevo.` });
        if (!args.preview) {
          leaving.push(item.id);
          changes = true;
        }
        continue;
      }
      // Un descuento grande en un producto sin tope espera confirmación, salvo que ya se haya confirmado ese precio o uno más bajo.
      const discount = discountOf(list, d.price);
      const confirm = cap === null && discount !== null && discount > BIG_DISCOUNT_PCT && !(item.confirmedPrice !== null && d.price >= Number(item.confirmedPrice));
      out.push({ ...base, result: 'change', after: { price: d.price, marginPct: d.marginPct }, why: d.note, confirm });
      if (!args.preview) {
        await db.promotionSlotItem.update({ where: { id: item.id }, data: { repriceTo: d.price, confirmNeeded: confirm, lastError: null, nextTryAt: null } });
        changes = true;
      }
    }
    if (changes && (Number(slot.targetMarginPct) !== target || (fresh && slot.targetWhy !== fresh.why))) await db.promotionSlot.update({ where: { id: slot.id }, data: { targetMarginPct: target, ...(fresh ? { targetWhy: fresh.why, strict: fresh.strict } : {}) } });
  }
  if (leaving.length > 0) {
    // Lo mismo que sacar y volver a evaluar: no queda como decisión de una persona, y la corrida la reinscribe.
    const { takeOut } = await import('./apply');
    const done = await takeOut(db, { accountId: args.accountId, itemIds: leaving, why: 'el precio de las reglas es más alto que el que tenía adentro, y adentro de la campaña el canal solo deja bajarlo', userId: args.userId ?? null, now, reevaluate: true });
    for (const r of out) {
      if (r.result !== 'leave') continue;
      const d = done.find((x) => x.itemId === r.itemId);
      r.left = d ? { ok: d.ok, message: d.message } : { ok: false, message: 'No se encontró el casillero para sacarla.' };
    }
  }
  return out;
}
