import { campaignPrice, campaignRevenue, dealPrice, pctUpToPrice } from '@/domain/promotions';
import { finalPriceFor, installmentCostPct, marginOf, wholeUp, type InstallmentPlan, type PricingParams } from '@/domain/pricing';
import { formatPrice } from '@/domain/money';
import { capPrice } from './params';

// Si una forma de cobro entra a una oferta, a qué precio y con qué
// rentabilidad. El descuento se mide por la rentabilidad que deja, no por el
// % que muestra el canal: se busca el precio que deja la rentabilidad de la
// franja; si el canal pone un tope más bajo, entra al tope mientras deje el
// piso o más; si no, queda afuera con el motivo. Sin la base de datos.

/** Lo que hace falta de una forma de cobro para sacar su rentabilidad. */
export type OptionEconomics = {
  // El costo de reposición sin IVA de lo que vende. Null si no está cargado.
  cost: number | null;
  params: PricingParams;
  // Su forma de cobro. Null si la app no la conoce.
  plan: InstallmentPlan | null;
  // El precio publicado que tiene hoy en el canal.
  listPrice: number | null;
};

export const OUT_REASONS = ['NOT_INVITED', 'BELOW_FLOOR', 'FORBIDDEN', 'UNDER_REVIEW', 'LOW_STOCK', 'NO_COST', 'CHANNEL_ONLY', 'REJECTED', 'MANUAL', 'NOT_PUBLISHED', 'TOO_SMALL', 'OVER_CAP', 'FULL_PRICE', 'BELOW_BASE', 'REEVALUATE'] as const;
export type OutReason = (typeof OUT_REASONS)[number];
export const OUT_REASON_LABEL: Record<OutReason, string> = {
  NOT_INVITED: 'No invitada',
  BELOW_FLOOR: 'Bajo el piso',
  FORBIDDEN: 'Prohibida',
  UNDER_REVIEW: 'En revisión',
  LOW_STOCK: 'Poco stock',
  NO_COST: 'Sin costo',
  CHANNEL_ONLY: 'Solo desde el canal',
  REJECTED: 'La rechazó el canal',
  MANUAL: 'Sacada a mano',
  NOT_PUBLISHED: 'Sin publicar',
  TOO_SMALL: 'Descuento menor al mínimo',
  OVER_CAP: 'Supera el tope de descuento',
  FULL_PRICE: 'Precio lleno',
  BELOW_BASE: 'Deja menos que la base',
  // Sacada de la campaña sin que quede como decisión de una persona: vuelve a entrar sola cuando el canal la invita y el precio de las reglas entra.
  REEVALUATE: 'Sacada, se vuelve a evaluar',
};

export type Decision =
  | { in: true; capped: boolean; price: number; discountPct: number | null; marginPct: number; note: string | null }
  | { in: false; reason: OutReason; text: string; price: number | null; marginPct: number | null };

const round2 = (n: number) => Math.round(n * 100) / 100;
const pctText = (n: number) => `${round2(n).toLocaleString('es-AR')} %`;

/** La rentabilidad que deja ese precio para el comprador, con lo que pone el canal si pone algo. Null sin costo o sin forma de cobro. */
export function marginAt(eco: OptionEconomics, price: number, channelPct: number | null = null, listPrice: number | null = eco.listPrice): number | null {
  if (eco.cost === null || !(eco.cost > 0) || eco.plan === null || installmentCostPct(eco.params, eco.plan) === null) return null;
  const revenue = campaignRevenue({ price, channelPct, listPrice });
  return revenue === null ? null : marginOf(revenue, eco.cost, eco.params, eco.plan);
}

/** El precio para el comprador que deja esa rentabilidad, en pesos enteros para arriba, descontando lo que pone el canal. */
export function priceForMargin(eco: OptionEconomics, marginPct: number, channelPct: number | null = null, listPrice: number | null = eco.listPrice): number | null {
  if (eco.cost === null || !(eco.cost > 0) || eco.plan === null || installmentCostPct(eco.params, eco.plan) === null) return null;
  const revenue = finalPriceFor(eco.cost, marginPct, eco.params, eco.plan);
  if (revenue === null) return null;
  const fromChannel = channelPct && listPrice ? (listPrice * channelPct) / 100 : 0;
  return Math.max(1, wholeUp(revenue - fromChannel));
}

const noCost = (eco: OptionEconomics): Decision | null =>
  eco.cost === null || !(eco.cost > 0)
    ? { in: false, reason: 'NO_COST', text: 'No tiene el costo cargado: sin costo no se sabe la rentabilidad.', price: null, marginPct: null }
    : eco.plan === null || installmentCostPct(eco.params, eco.plan) === null
      ? { in: false, reason: 'NO_COST', text: 'Falta el costo de su forma de cobro en Ajustes, Precios.', price: null, marginPct: null }
      : null;

/** Lo que el canal informa de una campaña para una forma de cobro. */
export type Invite = {
  status: 'invited' | 'scheduled' | 'active';
  // price: se suma eligiendo el precio; accept: aceptando el del canal; null: solo desde el canal.
  join: 'price' | 'accept' | null;
  // El precio para el comprador que informa el canal.
  price: number | null;
  minPrice: number | null;
  maxPrice: number | null;
  channelPct: number | null;
  listPrice: number | null;
};

/**
 * Una campaña del canal. target: la rentabilidad que busca la franja; floor:
 * el piso. La que ya está adentro o anotada sigue adentro, con lo que deja.
 */
// Cuánto puede quedar debajo de lo buscado una campaña que no admite menos, por el redondeo del precio a pesos.
const STRICT_SLACK_PCT = 0.5;

/**
 * strict: la campaña no entra dejando menos que lo buscado (lo que busca la base del producto). Si el precio más
 * alto que acepta el canal deja menos que eso, queda afuera con el motivo.
 */
export function decideCampaign(args: { eco: OptionEconomics; invite: Invite | null; targetMarginPct: number; floorMarginPct: number; below?: number | null; maxDiscountPct?: number | null; strict?: boolean }): Decision {
  const { eco, invite } = args;
  if (!invite) return { in: false, reason: 'NOT_INVITED', text: 'El canal no la invita a esta campaña.', price: null, marginPct: null };
  const listPrice = invite.listPrice ?? eco.listPrice;
  const at = (price: number) => marginAt(eco, price, invite.channelPct, listPrice);
  // El tope de descuento: el precio más bajo que puede pagar el comprador.
  const cap = args.maxDiscountPct ?? null;
  const lowest = capPrice(listPrice, cap);
  const overCap = (price: number): Decision => ({
    in: false,
    reason: 'OVER_CAP',
    text: `Supera el tope de descuento: el comprador pagaría ${formatPrice(price)} y con el tope de ${pctText(cap!)} no puede bajar de ${formatPrice(lowest!)}.`,
    price,
    marginPct: at(price) === null ? null : round2(at(price)!),
  });
  const belowBase = (price: number, margin: number, where: string): Decision => ({
    in: false,
    reason: 'BELOW_BASE',
    text: `${where}, ${formatPrice(price)}, deja ${pctText(margin)}: menos que el ${pctText(args.targetMarginPct)} que busca la base del producto. Queda afuera.`,
    price,
    marginPct: round2(margin),
  });
  if (invite.status !== 'invited') {
    const margin = invite.price !== null ? at(invite.price) : null;
    // Lo que ya está en el canal no se saca solo: se avisa.
    const notes = [
      margin !== null && margin < args.floorMarginPct ? `Ya está adentro y deja ${pctText(margin)}, menos que el piso de ${pctText(args.floorMarginPct)}.` : null,
      lowest !== null && invite.price !== null && invite.price < lowest ? `Ya está adentro y supera el tope de descuento de ${pctText(cap!)}: el comprador paga ${formatPrice(invite.price)} y el tope no deja bajar de ${formatPrice(lowest)}.` : null,
    ].filter(Boolean);
    return {
      in: true,
      capped: false,
      price: invite.price ?? 0,
      discountPct: null,
      marginPct: margin ?? 0,
      note: notes.length > 0 ? notes.join(' ') : null,
    };
  }
  const missing = noCost(eco);
  if (missing) return missing;
  if (invite.join === null) return { in: false, reason: 'CHANNEL_ONLY', text: 'A esta campaña solo se suma desde el canal.', price: invite.price, marginPct: invite.price !== null ? at(invite.price) : null };
  if (invite.join === 'accept') {
    if (invite.price === null) return { in: false, reason: 'CHANNEL_ONLY', text: 'El canal todavía no informa el precio de esta campaña.', price: null, marginPct: null };
    if (lowest !== null && invite.price < lowest) return overCap(invite.price);
    const margin = at(invite.price)!;
    if (margin < args.floorMarginPct) {
      return { in: false, reason: 'BELOW_FLOOR', text: `Al precio del canal, ${formatPrice(invite.price)}, deja ${pctText(margin)}: menos que el piso de ${pctText(args.floorMarginPct)}.`, price: invite.price, marginPct: round2(margin) };
    }
    if (args.strict && margin < args.targetMarginPct - STRICT_SLACK_PCT) return belowBase(invite.price, margin, 'Al precio del canal');
    return { in: true, capped: margin < args.targetMarginPct, price: invite.price, discountPct: null, marginPct: round2(margin), note: null };
  }
  // Sin la ventana de precios del canal no se puede saber de antemano si lo acepta: no se manda a ciegas.
  if (invite.minPrice === null && invite.maxPrice === null) return { in: false, reason: 'CHANNEL_ONLY', text: 'El canal no informa entre qué precios acepta: no se manda sin saberlo.', price: null, marginPct: null };
  // Eligiendo el precio: el que deja la rentabilidad buscada, dentro de lo que acepta el canal.
  // Con tope de descuento, nunca menos que el precio del tope.
  // Si la franja quedó con una rentabilidad buscada menor que el piso, vale el piso.
  const wanted = Math.max(priceForMargin(eco, Math.max(args.targetMarginPct, args.floorMarginPct), invite.channelPct, listPrice)!, lowest ?? 0);
  // Lo más alto que acepta: su tope, o un peso menos que el precio publicado.
  // below: en una relámpago o una oferta del día el canal además pide quedar por debajo de lo que el comprador paga hoy.
  // Para que el canal lo tome como una oferta, tiene que mejorar ese precio por lo menos en el descuento mínimo que acepta.
  const under = args.below !== null && args.below !== undefined && args.below > 1 ? Math.floor(args.below * (1 - OWN_DISCOUNT_RANGE.min / 100)) : Infinity;
  const top = Math.min(invite.maxPrice ?? Infinity, listPrice !== null ? listPrice - 1 : Infinity, under);
  // La campaña pide bajar más de lo que deja el tope: queda afuera.
  if (lowest !== null && Number.isFinite(top) && campaignPrice(top) < lowest) return overCap(campaignPrice(top));
  if (wanted <= top) {
    const price = Math.max(wanted, invite.minPrice !== null ? Math.ceil(invite.minPrice) : 0);
    const margin = at(price)!;
    // Ningún precio elegido por la app entra dejando menos que el piso.
    if (margin < args.floorMarginPct) return { in: false, reason: 'BELOW_FLOOR', text: `A ${formatPrice(price)} deja ${pctText(margin)}: menos que el piso de ${pctText(args.floorMarginPct)}.`, price, marginPct: round2(margin) };
    return { in: true, capped: false, price, discountPct: null, marginPct: round2(margin), note: null };
  }
  if (!Number.isFinite(top)) return { in: false, reason: 'CHANNEL_ONLY', text: 'El canal no informa entre qué precios acepta.', price: null, marginPct: null };
  const price = campaignPrice(top);
  const margin = at(price)!;
  if (margin < args.floorMarginPct) {
    const why = under <= (invite.maxPrice ?? Infinity) && Number.isFinite(under) ? `Tiene que quedar por debajo de lo que el comprador paga hoy; a ${formatPrice(price)}` : `Al tope del canal, ${formatPrice(price)},`;
    return { in: false, reason: 'BELOW_FLOOR', text: `${why} deja ${pctText(margin)}: menos que el piso de ${pctText(args.floorMarginPct)}.`, price, marginPct: round2(margin) };
  }
  if (args.strict && margin < args.targetMarginPct - STRICT_SLACK_PCT) return belowBase(price, margin, 'Al precio más alto que acepta la campaña');
  return { in: true, capped: true, price, discountPct: null, marginPct: round2(margin), note: `Entra al tope del canal: deja ${pctText(margin)}.` };
}

/** Entre qué % acepta el canal un descuento propio. */
export const OWN_DISCOUNT_RANGE = { min: 5, max: 79.99 };
// El descuento propio más chico que manda la app: el canal pide más de 5 %, y con 5 % justo lo rechaza
// ("must be more than 5 Percent").
export const OWN_DISCOUNT_SMALLEST = 5.01;
/** Si ese descuento propio es menos de lo que acepta el canal, contando el redondeo del precio a pesos. */
export const ownDiscountTooSmall = (listPrice: number, pct: number) => pct < OWN_DISCOUNT_SMALLEST || effectivePct(listPrice, dealPrice(listPrice, pct)) <= OWN_DISCOUNT_RANGE.min;

/**
 * El descuento propio de la capa base: el % sobre el precio publicado que
 * deja la rentabilidad buscada. Si para eso hace falta menos del mínimo que
 * acepta el canal, no se manda: queda afuera con ese motivo.
 */
export function decideOwnDiscount(args: { eco: OptionEconomics; targetMarginPct: number; floorMarginPct: number; maxDiscountPct?: number | null }): Decision {
  const { eco } = args;
  const missing = noCost(eco);
  if (missing) return missing;
  const list = eco.listPrice;
  if (list === null || !(list > 0)) return { in: false, reason: 'NOT_PUBLISHED', text: 'No tiene precio publicado en el canal.', price: null, marginPct: null };
  const wanted = priceForMargin(eco, args.targetMarginPct, null, list)!;
  // El descuento más grande que no baja de ese precio: el redondeo queda a favor de la tienda.
  let pct = pctUpToPrice(list, wanted) ?? 0;
  // La receta pide menos que el mínimo del canal: no se manda. Queda afuera con ese motivo.
  if (ownDiscountTooSmall(list, pct)) {
    const text =
      pct > 0
        ? `Para dejar ${pctText(args.targetMarginPct)} hace falta un descuento de ${pctText(pct)}, menos que el ${pctText(OWN_DISCOUNT_RANGE.min)} que acepta el canal: no se manda.`
        : `El precio publicado ya deja ${pctText(args.targetMarginPct)} o menos: no hay lugar para un descuento de ${pctText(OWN_DISCOUNT_RANGE.min)}, el mínimo que acepta el canal. No se manda.`;
    return { in: false, reason: 'TOO_SMALL', text, price: pct > 0 ? dealPrice(list, pct) : null, marginPct: pct > 0 ? round2(marginAt(eco, dealPrice(list, pct), null, list)!) : null };
  }
  if (pct > OWN_DISCOUNT_RANGE.max) pct = OWN_DISCOUNT_RANGE.max;
  // El tope de descuento: si la receta pide más, entra al tope.
  const cap = args.maxDiscountPct ?? null;
  let atCap = false;
  if (cap !== null && (pct > cap || dealPrice(list, pct) < capPrice(list, cap)!)) {
    const wantedPct = pct;
    pct = pctUpToPrice(list, capPrice(list, cap)!) ?? 0;
    if (ownDiscountTooSmall(list, pct)) {
      return { in: false, reason: 'OVER_CAP', text: `La receta pide ${pctText(wantedPct)} y el tope de descuento es de ${pctText(cap)}, menos que el ${pctText(OWN_DISCOUNT_RANGE.min)} que acepta el canal: sin descuento propio.`, price: null, marginPct: null };
    }
    atCap = true;
  }
  const price = dealPrice(list, pct);
  const margin = marginAt(eco, price, null, list)!;
  if (margin < args.floorMarginPct) {
    return { in: false, reason: 'BELOW_FLOOR', text: `Con ${pctText(pct)} de descuento deja ${pctText(margin)}: menos que el piso de ${pctText(args.floorMarginPct)}.`, price, marginPct: round2(margin) };
  }
  return { in: true, capped: false, price, discountPct: pct, marginPct: round2(margin), note: atCap ? `Va al tope de descuento, ${pctText(cap!)}: deja ${pctText(margin)}, más que lo buscado.` : null };
}

/** El descuento que resulta de verdad, con el precio con descuento ya redondeado a pesos. */
export function effectivePct(listPrice: number, deal: number): number {
  return listPrice > 0 ? (1 - deal / listPrice) * 100 : 0;
}

/**
 * Un descuento por cantidad: lo que deja cada unidad cuando el comprador
 * lleva la cantidad de la campaña. effectivePct: el descuento por unidad que
 * resulta ("llevá 3 y pagá 2" es 33,33 %).
 */
export function decideVolume(args: { eco: OptionEconomics; effectivePct: number; channelPct: number | null; floorMarginPct: number; targetMarginPct: number; maxDiscountPct?: number | null }): Decision {
  const { eco } = args;
  const missing = noCost(eco);
  if (missing) return missing;
  const list = eco.listPrice;
  if (list === null || !(list > 0)) return { in: false, reason: 'NOT_PUBLISHED', text: 'No tiene precio publicado en el canal.', price: null, marginPct: null };
  const price = Math.round(list * (1 - args.effectivePct / 100));
  if (args.maxDiscountPct != null && args.effectivePct > args.maxDiscountPct) {
    return { in: false, reason: 'OVER_CAP', text: `Supera el tope de descuento: llevando la cantidad, cada unidad baja ${pctText(args.effectivePct)} y el tope es de ${pctText(args.maxDiscountPct)}.`, price, marginPct: marginAt(eco, price, args.channelPct, list) === null ? null : round2(marginAt(eco, price, args.channelPct, list)!) };
  }
  const margin = marginAt(eco, price, args.channelPct, list)!;
  if (margin < args.floorMarginPct) {
    return { in: false, reason: 'BELOW_FLOOR', text: `Llevando la cantidad, cada unidad deja ${pctText(margin)}: menos que el piso de ${pctText(args.floorMarginPct)}.`, price, marginPct: round2(margin) };
  }
  return { in: true, capped: margin < args.targetMarginPct, price, discountPct: round2(args.effectivePct), marginPct: round2(margin), note: null };
}

/** El descuento por unidad de una campaña por cantidad, en %. Null si no se puede saber. */
export function volumeEffectivePct(c: { kind: 'lleva_paga' | 'descuento_llevando' | 'descuento_en_la_unidad' | null; buyQuantity: number | null; payQuantity: number | null; discountPct: number | null }): number | null {
  if (!c.kind || !c.buyQuantity || c.buyQuantity < 1) return null;
  if (c.kind === 'lleva_paga') return c.payQuantity && c.payQuantity < c.buyQuantity ? ((c.buyQuantity - c.payQuantity) / c.buyQuantity) * 100 : null;
  if (c.discountPct === null) return null;
  return c.kind === 'descuento_llevando' ? c.discountPct : c.discountPct / c.buyQuantity;
}
