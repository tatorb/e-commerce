import type { PrismaClient } from '@/generated/prisma/client';
import { decideCampaign, marginAt } from '@/domain/promo/entry';
import { BIG_DISCOUNT_PCT, discountOf } from '@/domain/promo/params';
import { targetMargin } from '@/domain/promo/plan';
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
// qué. Recibe la base por parámetro para poder probarlo.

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
  // change: se le cambia el precio; same: ya está en el precio que toca; untouched: no se toca, con el motivo.
  result: 'change' | 'same' | 'untouched';
  why: string | null;
  before: { price: number | null; marginPct: number | null };
  after: { price: number; marginPct: number } | null;
  // Un descuento grande sin tope: no se manda hasta que una persona lo confirme.
  confirm: boolean;
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const pct = (n: number) => `${round2(n).toLocaleString('es-AR')} %`;

/**
 * Las formas de cobro del producto que están adentro de un evento en curso, con el precio que tienen y el que les
 * toca ahora. preview: solo las devuelve. Sin preview, a las que cambian les deja anotado el precio nuevo para que lo
 * mande la corrida, y la franja queda con la rentabilidad de ahora. No toca los picos, ni lo armado o decidido a
 * mano, ni los productos en Manual.
 */
export async function readjustEvents(db: Db, args: { accountId: string; productId: string; preview?: boolean; now?: Date }): Promise<Readjust[]> {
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
  for (const slot of slots) {
    // La rentabilidad que busca el evento con las reglas de ahora, nunca debajo de su piso.
    const target = recipe ? targetMargin(recipe.eventMarginPct, settings.thresholds, 0, floor) : Math.max(floor, Number(slot.targetMarginPct));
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
      const base = { itemId: item.id, slotId: slot.id, slot: slot.name, publicationId: item.publicationId, externalId: item.publication.externalId, type: row.type, kind: row.kind, before: { price: priceNow, marginPct: marginNow === null ? null : round2(marginNow) }, confirm: false };
      const under = marginNow !== null && marginNow < floor ? ` Hoy deja ${pct(marginNow)}, menos que el piso de ${pct(floor)} de los eventos: si no la querés ahí, sacala a mano.` : '';
      if (!canRepriceCampaign(item.publication.store.channel.kind, row.ref)) {
        out.push({ ...base, result: 'untouched', after: null, why: `${row.kind}: en este tipo de campaña ${promo.channelName} no deja cambiar el precio de una publicación que ya participa (el precio lo pone el canal). No se toca.${under}` });
        continue;
      }
      // Como si la invitaran de nuevo: el precio que deja la rentabilidad del evento, dentro de lo que acepta el canal.
      const d = decideCampaign({ eco: o.eco, invite: { ...row, status: 'invited', join: 'price' }, targetMarginPct: target, floorMarginPct: floor, maxDiscountPct: cap });
      if (!d.in) {
        out.push({ ...base, result: 'untouched', after: null, why: `No hay un precio que la deje en regla: ${d.text} Sigue adentro como está: la app no la saca sola.` });
        continue;
      }
      if (priceNow !== null && Math.abs(d.price - priceNow) < 1) {
        out.push({ ...base, result: 'same', after: null, why: null });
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
    if (changes && Number(slot.targetMarginPct) !== target) await db.promotionSlot.update({ where: { id: slot.id }, data: { targetMarginPct: target } });
  }
  return out;
}
