import type { PrismaClient } from '@/generated/prisma/client';
import { planLabel } from '@/domain/pricing';
import { marginAt, OUT_REASON_LABEL, type OptionEconomics, type OutReason } from '@/domain/promo/entry';
import { layerOfType, type Layer, type SlotKind, type TargetWhy } from '@/domain/promo/plan';
import { objectiveOf, type Mode, type Objective, type PromoTags, type TagGroup } from '@/domain/promo/tags';
import type { Calc } from '@/domain/promo/quote';
import { calcOf } from './enroll';
import { decideItem, ITEM_STATE_LABEL, type ItemState } from './plan';
import { loadProductPromo, type ProductPromo, type PromoOption } from './product';
import { settingsFor } from './params';
import { loadPromoSettings, type PromoSettings } from './settings';
import { COMPETITION_LABEL } from '@/domain/promo/tags';
import { classifyAccount } from './classify';

/**
 * Por qué tiene cada etiqueta, con la regla y la competencia de ahora. Lo guardado es de la última vez que se
 * clasificó: si después cambió la competencia cargada o la lista de marcas que cuentan, quedaba viejo.
 */
async function freshWhy(db: Db, accountId: string, promo: ProductPromo, now: Date): Promise<Partial<Record<TagGroup, string>>> {
  const fresh = (await classifyAccount(db, { accountId, productIds: [promo.productId], apply: false, includeManual: true, now }).catch(() => null))?.products[0];
  if (!fresh) return promo.why;
  const why = { ...promo.why };
  if (fresh.lifecycle) why.lifecycle = fresh.lifecycle.why;
  if (fresh.competition) {
    const c = fresh.competition;
    // Si con los datos de ahora la regla propone otra cosa y todavía no se reclasificó, se dice.
    const label = c.proposed ? COMPETITION_LABEL[c.proposed] : 'sin etiqueta';
    why.competition = c.changes ? `${c.why} Con esto la regla propone «${label}»: se aplica al reclasificar o al rearmar el almanaque.` : c.why;
  } else if (fresh.competitionUnknown[0]) why.competition = fresh.competitionUnknown[0];
  return why;
}

// La vista de promociones de un producto: la grilla de medidas por formas de
// cobro y, para cada franja u oferta del canal, qué pasa en cada casillero:
// adentro, al tope o afuera y por qué. Las franjas del almanaque van con lo
// guardado; las campañas del canal que todavía no tienen franja se calculan
// en el momento con la rentabilidad saludable. Solo lee.

type Db = PrismaClient;

// Recién prendido, el canal puede tardar en mostrarlo: en ese rato no se da por frenado.
const SETTLE_MS = 90 * 60_000;

export type GridCell = {
  publicationId: string;
  state: ItemState;
  // En palabras: "Adentro", "Al tope", "Afuera: bajo el piso".
  label: string;
  capped: boolean;
  reason: OutReason | null;
  text: string | null;
  price: number | null;
  discountPct: number | null;
  marginPct: number | null;
  lastError: string | null;
  itemId: string | null;
  // Un descuento grande que espera la confirmación de una persona.
  confirm?: boolean;
  // Un descuento propio que figura prendido pero el canal no lo aplica: lo frena esa campaña mientras invita.
  blockedBy?: string;
};

export type GridColumn = {
  // El id de la franja, o null si es una campaña del canal sin franja.
  slotId: string | null;
  group: string | null;
  layer: Layer;
  kind: SlotKind;
  name: string;
  campaignKind: string | null;
  start: Date | null;
  finish: Date | null;
  targetMarginPct: number;
  // En una campaña del canal, de dónde sale esa rentabilidad. Null: no es una campaña o todavía no se rearmó.
  targetWhy: TargetWhy | null;
  // PLAN, MANUAL, o CHANNEL si todavía no está en el almanaque.
  source: 'PLAN' | 'MANUAL' | 'CHANNEL';
  cancelled: boolean;
  note: string | null;
  cells: GridCell[];
  counts: { in: number; capped: number; out: number; failed: number };
};

export type GridOption = {
  publicationId: string;
  externalId: string | null;
  plan: number | null;
  planLabel: string;
  status: string;
  listPrice: number | null;
  discountNow: number | null;
  marginNow: number | null;
  // Lo que deja el precio de lista, sin ningún descuento.
  marginList: number | null;
  cost: number | null;
  excluded: boolean;
  excludedWhy: string | null;
  // Hoy no tiene ninguna promoción vigente en el canal: el comprador paga el precio de lista. Por qué, si se sabe.
  noOffer?: string;
};

// title: el título de su publicación principal, para distinguir dos publicaciones distintas de la misma medida.
export type GridMeasure = { mainId: string; measure: string | null; title: string | null; stock: number | null; options: GridOption[] };

export type EnrollInvite = { status: string; join: string | null; fixedPrice: boolean; price: number | null; minPrice: number | null; maxPrice: number | null; channelPct: number | null; sellerPct: number | null; listPrice: number | null; stockMin: number | null; stockMax: number | null };
export type EnrollCampaign = { group: string; name: string; kindLabel: string; type: string; layer: Layer; start: Date | null; finish: Date | null; invites: Record<string, EnrollInvite> };
export type EnrollData = {
  calc: Record<string, Calc & { stock: number | null }>;
  campaigns: EnrollCampaign[];
  // Los eventos del calendario que todavía no terminaron, para dejar una reserva.
  events: { id: string; name: string; start: Date; finish: Date }[];
};

export type ProductGrid = {
  productId: string;
  name: string;
  brand: string | null;
  channelName: string;
  tags: PromoTags;
  manual: TagGroup[];
  why: Partial<Record<TagGroup, string>>;
  objective: Objective | null;
  plannedAt: Date | null;
  competitor: ProductPromo['competitor'];
  thresholds: PromoSettings['thresholds'];
  // Los parámetros de promoción que valen para el producto, de dónde sale cada uno, y lo guardado en cada nivel.
  params: ProductPromo['params'];
  paramLevels: ProductPromo['paramLevels'];
  // Quién arma su almanaque, y si la cuenta tiene puesto el freno de emergencia.
  mode: Mode;
  paused: boolean;
  // Cuándo se leyeron del canal las invitaciones de este producto: lo más viejo.
  invitationsAt: Date | null;
  // Cuándo se armó esta vista: la línea de tiempo arranca ahí.
  now: Date;
  // Lo que hace falta para inscribir a mano: las cuentas de cada publicación, las campañas a las que el canal invita y los eventos del calendario.
  enroll: EnrollData;
  measures: GridMeasure[];
  columns: GridColumn[];
};

export function cellLabel(state: ItemState, capped: boolean, reason: OutReason | null): string {
  if (state === 'OUT') return reason ? `Afuera: ${OUT_REASON_LABEL[reason].toLowerCase()}` : 'Afuera';
  // Prendido, pero las reglas ya lo marcaron para sacarlo en la próxima corrida.
  if (state === 'ON' && reason) return `Adentro, se saca: ${OUT_REASON_LABEL[reason].toLowerCase()}`;
  if (capped && (state === 'PLANNED' || state === 'SCHEDULED' || state === 'ON')) return state === 'PLANNED' ? 'Por entrar, al tope' : `${ITEM_STATE_LABEL[state]}, al tope`;
  return ITEM_STATE_LABEL[state];
}

const num = (v: { toString(): string } | null) => (v === null ? null : Number(v.toString()));

function listMargin(o: { eco: OptionEconomics }): number | null {
  const m = o.eco.listPrice !== null ? marginAt(o.eco, o.eco.listPrice) : null;
  return m === null ? null : Math.round(m * 100) / 100;
}

function counts(cells: GridCell[]): GridColumn['counts'] {
  const live = (c: GridCell) => !c.blockedBy && (c.state === 'PLANNED' || c.state === 'SCHEDULED' || c.state === 'ON');
  return { in: cells.filter(live).length, capped: cells.filter((c) => live(c) && c.capped).length, out: cells.filter((c) => c.state === 'OUT' || c.blockedBy).length, failed: cells.filter((c) => c.state === 'FAILED').length };
}

/** La grilla de un producto. Null si no es de la cuenta. */
export async function loadProductGrid(db: Db, accountId: string, productId: string, now = new Date()): Promise<ProductGrid | null> {
  const promo = await loadProductPromo(db, accountId, productId);
  if (!promo) return null;
  const settings = settingsFor(await loadPromoSettings(db, accountId), promo.params);
  const live = promo.options.filter((o) => o.status !== 'CLOSED' && o.status !== 'DELETED');
  const measures: GridMeasure[] = [];
  for (const o of live) {
    let m = measures.find((x) => x.mainId === o.mainId);
    if (!m) measures.push((m = { mainId: o.mainId, measure: o.measure, title: live.find((x) => x.publicationId === o.mainId)?.title ?? o.title, stock: o.stock, options: [] }));
    m.options.push({
      publicationId: o.publicationId,
      externalId: o.externalId,
      plan: o.plan,
      planLabel: o.plan === null ? 'Otra forma de cobro' : planLabel(o.plan),
      status: o.status,
      listPrice: o.eco.listPrice,
      discountNow: o.discountNow,
      marginNow: o.marginNow === null ? null : Math.round(o.marginNow * 100) / 100,
      marginList: listMargin(o),
      cost: o.eco.cost,
      excluded: o.excluded,
      excludedWhy: o.excludedWhy,
    });
  }
  const slots = await db.promotionSlot.findMany({ where: { productId, finish: { gt: now } }, orderBy: [{ start: 'asc' }, { createdAt: 'asc' }], include: { items: true } });
  // El canal no muestra descuento propio en esa forma de cobro y una campaña que lo frena la está invitando: aunque la
  // app lo haya prendido, el comprador paga el precio publicado.
  // Adentro de una campaña del canal: lo dice el canal, o la app la inscribió y ya empezó. Ahí el comprador paga el
  // precio de la campaña, y que el descuento propio no se vea es lo esperado.
  const inCampaign = (o: PromoOption) =>
    promo.campaigns.some((c) => c.publicationId === o.publicationId && c.status === 'active') ||
    slots.some((sl) => sl.kind === 'CAMPAIGN' && !sl.cancelled && sl.start.getTime() <= now.getTime() && sl.items.some((it) => it.publicationId === o.publicationId && it.state === 'ON'));
  const pausedBy = (o: PromoOption): string | null => {
    if ((o.discountNow !== null && o.discountNow > 0) || inCampaign(o)) return null;
    const names = [...new Set(promo.campaigns.filter((c) => c.publicationId === o.publicationId && c.pausesOwnDiscount && c.status === 'invited' && (c.finish === null || c.finish > now)).map((c) => c.name))];
    return names.length > 0 ? names.join(' y ') : null;
  };
  // Las que hoy no tienen ninguna promoción vigente en el canal.
  for (const m of measures) {
    for (const g of m.options) {
      const o = live.find((x) => x.publicationId === g.publicationId)!;
      if ((o.discountNow !== null && o.discountNow > 0) || inCampaign(o) || !o.externalId) continue;
      const by = pausedBy(o);
      g.noOffer = by ? `No tiene descuento propio en ${promo.channelName} y no está adentro de ninguna campaña: mientras invita a ${by}, ${promo.channelName} frena el descuento propio. El comprador paga el precio publicado.` : `No tiene descuento propio en ${promo.channelName} y no está adentro de ninguna campaña. El comprador paga el precio publicado.`;
    }
  }
  const kindOf = new Map(promo.campaigns.map((c) => [c.group, c.kind]));
  const columns: GridColumn[] = slots.map((s) => {
    const cells = live.flatMap((o): GridCell[] => {
      const i = s.items.find((x) => x.publicationId === o.publicationId);
      if (!i) return [];
      const state = i.state as ItemState;
      const reason = i.reason as OutReason | null;
      const blockedBy = s.kind === 'OWN_DISCOUNT' && state === 'ON' && !(i.appliedAt && now.getTime() - i.appliedAt.getTime() < SETTLE_MS) ? pausedBy(o) : null;
      if (blockedBy) return [{ publicationId: o.publicationId, state, label: `Afuera: lo frena la campaña ${blockedBy}`, blockedBy, capped: i.capped, reason, text: `Figura prendido, pero ${promo.channelName} no lo aplica: mientras invita a ${blockedBy}, frena el descuento propio. El comprador paga el precio publicado.`, price: num(i.price), discountPct: num(i.discountPct), marginPct: num(i.marginPct), lastError: i.lastError, itemId: i.id }];
      return [{ publicationId: o.publicationId, state, label: cellLabel(state, i.capped, reason), capped: i.capped, reason, text: i.reasonText, price: num(i.price), discountPct: num(i.discountPct), marginPct: num(i.marginPct), lastError: i.lastError, itemId: i.id, confirm: i.confirmNeeded && state === 'PLANNED' }];
    });
    return {
      slotId: s.id,
      group: s.group,
      layer: s.layer as Layer,
      kind: s.kind as SlotKind,
      name: s.name,
      campaignKind: s.group ? (kindOf.get(s.group) ?? null) : null,
      start: s.start,
      finish: s.finish,
      targetMarginPct: Number(s.targetMarginPct),
      targetWhy: (s.targetWhy as TargetWhy | null) ?? null,
      source: s.source === 'MANUAL' ? 'MANUAL' : 'PLAN',
      cancelled: s.cancelled,
      note: s.note,
      cells,
      counts: counts(cells),
    };
  });
  // Las campañas del canal que todavía no tienen franja: se muestran igual, calculadas con la rentabilidad saludable.
  const withSlot = new Set(slots.map((s) => s.group).filter(Boolean));
  const seen = new Set<string>();
  for (const c of promo.campaigns) {
    if (withSlot.has(c.group) || seen.has(c.group)) continue;
    if (c.finish && c.finish.getTime() <= now.getTime()) continue;
    seen.add(c.group);
    const { layer, kind } = layerOfType(c.type);
    const target = settings.thresholds.healthyMarginPct;
    const cells = live.map((o): GridCell => {
      const d = decideItem({ slot: { kind, group: c.group, targetMarginPct: target, layer }, option: o, promo, settings });
      return { publicationId: o.publicationId, state: d.state, label: cellLabel(d.state, d.capped, d.reason), capped: d.capped, reason: d.reason, text: d.reasonText, price: d.price, discountPct: d.discountPct, marginPct: d.marginPct, lastError: null, itemId: null };
    });
    const same = promo.campaigns.filter((x) => x.group === c.group);
    const starts = same.map((x) => x.start).filter((d): d is Date => d !== null);
    const finishes = same.map((x) => x.finish).filter((d): d is Date => d !== null);
    columns.push({
      slotId: null,
      group: c.group,
      layer,
      kind,
      name: c.name,
      campaignKind: c.kind,
      start: starts.length > 0 ? new Date(Math.min(...starts.map((d) => d.getTime()))) : null,
      finish: finishes.length > 0 ? new Date(Math.max(...finishes.map((d) => d.getTime()))) : null,
      targetMarginPct: target,
      targetWhy: null,
      source: 'CHANNEL',
      cancelled: false,
      note: null,
      cells,
      counts: counts(cells),
    });
  }
  const campaigns: EnrollCampaign[] = [];
  for (const c of promo.campaigns) {
    if (c.finish && c.finish.getTime() <= now.getTime()) continue;
    let row = campaigns.find((x) => x.group === c.group);
    if (!row) campaigns.push((row = { group: c.group, name: c.name, kindLabel: c.kind, type: c.type, layer: layerOfType(c.type).layer, start: c.start, finish: c.finish, invites: {} }));
    if (c.start && (!row.start || c.start < row.start)) row.start = c.start;
    if (c.finish && (!row.finish || c.finish > row.finish)) row.finish = c.finish;
    row.invites[c.publicationId] = { status: c.status, join: c.join, fixedPrice: c.type === 'VOLUME' || c.join === 'accept', price: c.price, minPrice: c.minPrice, maxPrice: c.maxPrice, channelPct: c.channelPct, sellerPct: c.sellerPct, listPrice: c.listPrice, stockMin: c.stockMin, stockMax: c.stockMax };
  }
  const events = promo.mode === 'MANUAL' ? await db.promotionEvent.findMany({ where: { accountId, finish: { gt: now } }, orderBy: { start: 'asc' }, select: { id: true, name: true, start: true, finish: true } }) : [];
  const seenAt = promo.campaigns.map((c) => c.seenAt.getTime());
  return {
    productId: promo.productId,
    name: promo.name,
    brand: promo.brand,
    channelName: promo.channelName,
    tags: promo.tags,
    manual: promo.manual,
    why: await freshWhy(db, accountId, promo, now),
    objective: objectiveOf(promo.tags),
    plannedAt: promo.plannedAt,
    competitor: promo.competitor,
    thresholds: settings.thresholds,
    params: promo.params,
    paramLevels: promo.paramLevels,
    mode: promo.mode,
    paused: settings.paused,
    invitationsAt: seenAt.length > 0 ? new Date(Math.min(...seenAt)) : settings.sweptAt,
    now,
    enroll: { calc: Object.fromEntries(live.map((o) => [o.publicationId, { ...calcOf(o), stock: o.stock }])), campaigns, events },
    measures,
    columns,
  };
}
