import type { PrismaClient } from '@/generated/prisma/client';
import { diffSlots, planSlots, type Layer, type PlannedSlot, type SlotKind } from '@/domain/promo/plan';
import { discountOf, patchParams, resolveParams, type ParamsPatch, type ResolvedParams } from '@/domain/promo/params';
import type { OutReason } from '@/domain/promo/entry';
import type { InstallmentPlan } from '@/domain/pricing';
import { unitsLast90 } from '@/lib/sales/units';
import { classifyAccount } from './classify';
import { settingsFor } from './params';
import { campaignInfos, competitorMargins, decideItem, loadEvents, startOfDay, type ItemState } from './plan';
import { loadProductPromo, type ProductPromo } from './product';
import { loadPromoSettings, PromoError } from './settings';

// La vista previa del almanaque: las franjas que armarían las reglas, con el
// precio para el comprador de cada forma de cobro y su descuento sobre el
// precio publicado. No guarda nada. Recibe la base por parámetro.

type Db = PrismaClient;

export type PreviewItem = {
  publicationId: string;
  externalId: string | null;
  measure: string | null;
  plan: InstallmentPlan | null;
  listPrice: number | null;
  state: ItemState;
  // El precio para el comprador y su descuento sobre el precio publicado, en %.
  price: number | null;
  discountPct: number | null;
  marginPct: number | null;
  reason: OutReason | null;
  text: string | null;
  // Un descuento grande sin tope: no se manda sin confirmación.
  big: boolean;
};

export type PreviewSlot = {
  // nueva: la crearía; cambia: ya está y cambiaría de fechas o de rentabilidad; sigue: queda como está.
  change: 'nueva' | 'cambia' | 'sigue';
  layer: Layer;
  kind: SlotKind;
  group: string | null;
  name: string;
  start: Date;
  finish: Date;
  targetMarginPct: number;
  why: PlannedSlot['why'];
  items: PreviewItem[];
};

export type PlanPreview = {
  productId: string;
  name: string;
  // Por qué no hay almanaque que mostrar.
  skipped: string | null;
  params: ResolvedParams;
  slots: PreviewSlot[];
  // Las franjas de hoy que se irían.
  removed: number;
  // Las formas de cobro con un descuento que espera confirmación.
  toConfirm: number;
};

/**
 * El almanaque que armarían las reglas para un producto, sin guardar.
 * asAuto: como si estuviera en Automático, con las etiquetas que le pondría la regla.
 * params: probar con otros parámetros propios del producto, sin guardarlos.
 */
export async function previewPlan(db: Db, args: { accountId: string; productId: string; asAuto?: boolean; params?: ParamsPatch; now?: Date }): Promise<PlanPreview> {
  const now = args.now ?? new Date();
  const account = await db.account.findUnique({ where: { id: args.accountId }, select: { timezone: true } });
  if (!account) throw new PromoError('La cuenta no existe.');
  let promo: ProductPromo | null = await loadProductPromo(db, args.accountId, args.productId);
  if (!promo) throw new PromoError('El producto no es de esta cuenta.');
  if (args.params) {
    const paramLevels = { ...promo.paramLevels, product: patchParams(promo.paramLevels.product ?? {}, args.params) };
    promo = { ...promo, paramLevels, params: resolveParams(paramLevels) };
  }
  const manual = promo.mode !== 'AUTO';
  if (manual && args.asAuto) {
    // Con las etiquetas que le pondría la regla al pasar, sin guardarlas.
    const proposed = (await classifyAccount(db, { accountId: args.accountId, productIds: [promo.productId], apply: false, includeManual: true, now })).products[0];
    const lifecycle = proposed?.lifecycle && !proposed.lifecycle.manual ? proposed.lifecycle.proposed : promo.tags.lifecycle;
    const competition = proposed?.competition && !proposed.competition.manual ? proposed.competition.proposed : promo.tags.competition;
    promo = { ...promo, mode: 'AUTO', tags: { ...promo.tags, lifecycle: lifecycle ?? 'GROWING', competition } };
  }
  const result: PlanPreview = { productId: promo.productId, name: promo.name, skipped: null, params: promo.params, slots: [], removed: 0, toConfirm: 0 };
  if (promo.mode !== 'AUTO') result.skipped = 'Está en Manual: su almanaque lo arma una persona.';
  else if (promo.tags.lifecycle === null) result.skipped = 'Todavía no tiene ciclo de vida: sin esa etiqueta no se arma el almanaque.';
  else if (promo.options.length === 0) result.skipped = 'No tiene publicaciones en el canal.';
  if (result.skipped) return result;

  const settings = settingsFor(await loadPromoSettings(db, args.accountId), promo.params);
  const today = startOfDay(now, account.timezone);
  // Al pasar de Manual, las franjas a mano se reemplazan: la vista previa muestra solo las de las reglas.
  const rows = manual ? [] : await db.promotionSlot.findMany({ where: { productId: promo.productId, finish: { gt: now } }, include: { items: true } });
  const existing = rows.map((s) => ({
    id: s.id,
    layer: s.layer as Layer,
    kind: s.kind as SlotKind,
    group: s.group,
    eventId: s.eventId,
    start: s.start,
    finish: s.finish,
    source: s.source === 'MANUAL' ? ('MANUAL' as const) : ('PLAN' as const),
    cancelled: s.cancelled,
    locked: s.start.getTime() <= now.getTime() || s.items.some((i) => i.appliedAt !== null),
  }));
  const sold = await unitsLast90(db, promo.options.map((o) => o.publicationId), now);
  const planned = planSlots({
    today,
    tags: promo.tags,
    rules: settings.rules,
    thresholds: settings.thresholds,
    events: await loadEvents(db, args.accountId, today),
    campaigns: campaignInfos(promo.campaigns),
    hasSales: [...sold.values()].some((n) => n > 0),
    ...competitorMargins(promo, settings.rules.classify),
    existing,
  });
  const diff = diffSlots(existing, planned);
  result.removed = diff.remove.length;
  const final: { slot: PlannedSlot; change: PreviewSlot['change'] }[] = [];
  // De las franjas que ya están, lo guardado en cada casillero: lo que ya se mandó, lo confirmado y lo cargado a mano.
  const stored = new Map<PlannedSlot, (typeof rows)[number]>();
  for (const r of rows) {
    if (diff.remove.includes(r.id) || r.cancelled) continue;
    const u = diff.update.find((x) => x.id === r.id);
    const before: PlannedSlot = { layer: r.layer as Layer, kind: r.kind as SlotKind, group: r.group, name: r.name, eventId: r.eventId, start: r.start, finish: r.finish, targetMarginPct: Number(r.targetMarginPct), why: r.targetWhy as PlannedSlot['why'], strict: r.strict };
    const changed = u && (u.slot.start.getTime() !== r.start.getTime() || u.slot.finish.getTime() !== r.finish.getTime() || u.slot.targetMarginPct !== Number(r.targetMarginPct));
    const slot = u ? u.slot : before;
    stored.set(slot, r);
    final.push({ slot, change: changed ? 'cambia' : 'sigue' });
  }
  for (const s of diff.create) final.push({ slot: s, change: 'nueva' });
  final.sort((a, b) => a.slot.start.getTime() - b.slot.start.getTime());
  const live = promo.options.filter((o) => o.status !== 'CLOSED' && o.status !== 'DELETED');
  for (const { slot, change } of final) {
    const row = stored.get(slot);
    const items = live.flatMap((o): PreviewItem[] => {
      const prev = row?.items.find((i) => i.publicationId === o.publicationId);
      // Una franja armada a mano, y lo que ya se mandó o se sacó a mano, no lo vuelven a decidir las reglas: va como está guardado.
      if (row && (row.source === 'MANUAL' || (prev && (prev.appliedAt !== null || prev.state === 'ENDED' || prev.reason === 'MANUAL')))) {
        if (!prev) return [];
        const price = prev.price === null ? null : Number(prev.price);
        const inside = prev.state !== 'OUT' && prev.state !== 'FAILED';
        return [{
          publicationId: o.publicationId,
          externalId: o.externalId,
          measure: o.measure,
          plan: o.plan,
          listPrice: o.eco.listPrice,
          state: prev.state as ItemState,
          price: inside ? price : null,
          discountPct: inside ? discountOf(o.eco.listPrice, price) : null,
          marginPct: prev.marginPct === null ? null : Number(prev.marginPct),
          reason: prev.reason as OutReason | null,
          text: prev.reasonText,
          big: prev.confirmNeeded && prev.state === 'PLANNED',
        }];
      }
      const d = decideItem({ slot: { kind: slot.kind, group: slot.group, targetMarginPct: slot.targetMarginPct, layer: slot.layer, strict: slot.strict }, option: o, promo: promo!, settings });
      const inside = d.state !== 'OUT';
      // Lo que la persona ya confirmó a ese precio o a uno más bajo no vuelve a esperar confirmación.
      const confirmed = prev?.confirmedPrice != null && d.price !== null && d.price >= Number(prev.confirmedPrice);
      return [{
        publicationId: o.publicationId,
        externalId: o.externalId,
        measure: o.measure,
        plan: o.plan,
        listPrice: o.eco.listPrice,
        state: d.state,
        price: inside ? d.price : null,
        discountPct: inside ? discountOf(o.eco.listPrice, d.price) : null,
        marginPct: d.marginPct,
        reason: d.reason,
        text: d.reasonText,
        big: Boolean(d.big) && !confirmed,
      }];
    });
    result.toConfirm += items.filter((i) => i.big).length;
    result.slots.push({ change, layer: slot.layer, kind: slot.kind, group: slot.group, name: slot.name, start: slot.start, finish: slot.finish, targetMarginPct: slot.targetMarginPct, why: slot.why ?? null, items });
  }
  return result;
}
