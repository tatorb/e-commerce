import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { PRICING_DEFAULTS } from '@/domain/pricing';
import { decideCampaign, decideOwnDiscount, decideVolume, priceForMargin, type Invite, type OptionEconomics } from '@/domain/promo/entry';
import { capPrice, discountOf, patchParams, resolveParams } from '@/domain/promo/params';
import { applyDue, confirmBigDiscounts, dueActions, pendingConfirmations } from '@/lib/promo/apply';
import { saveAccountParams, saveBrandParams, saveProductParams } from '@/lib/promo/params';
import { generatePlan } from '@/lib/promo/plan';
import { previewPlan } from '@/lib/promo/preview';
import { loadProductGrid } from '@/lib/promo/view';
import { TRANSACTION_OPTIONS } from '@/lib/transaction-options';

// Los parámetros de promoción por producto, marca y cuenta: el tope de
// descuento, el precio lleno y la confirmación de los descuentos grandes.
// Datos inventados.

const params = { ...PRICING_DEFAULTS, shipping: 0 };
const eco = (over: Partial<OptionEconomics> = {}): OptionEconomics => ({ cost: 10_000, params, plan: 0, listPrice: null, ...over });
// Un precio publicado que deja 75 %: la receta de 25 % pediría un descuento enorme.
const list = priceForMargin(eco(), 75)!;
const invite = (over: Partial<Invite> = {}): Invite => ({ status: 'invited', join: 'price', price: null, minPrice: null, maxPrice: null, channelPct: null, listPrice: list, ...over });

describe('parámetros de promoción: los tres niveles', () => {
  const thresholds = { healthyMarginPct: 15, floorMarginPct: 10 };

  it('cada parámetro se hereda por separado: producto, marca y cuenta', () => {
    const r = resolveParams({ account: { maxDiscountPct: 30 }, accountThresholds: thresholds, brand: { maxDiscountPct: 20, healthyMarginPct: 25 }, product: { maxDiscountPct: 15 } });
    expect(r.maxDiscountPct).toEqual({ value: 15, from: 'producto' });
    expect(r.healthyMarginPct).toEqual({ value: 25, from: 'marca' });
    expect(r.floorMarginPct).toEqual({ value: 10, from: 'cuenta' });
    expect(r.fullPrice).toEqual({ value: false, from: null });
    // Sin nada cargado, sin tope.
    expect(resolveParams({ account: {}, accountThresholds: thresholds, brand: null, product: null }).maxDiscountPct).toEqual({ value: null, from: null });
  });

  it('null vuelve a heredar y lo que no se manda queda', () => {
    expect(patchParams({ maxDiscountPct: 15, fullPrice: true }, { maxDiscountPct: null })).toEqual({ fullPrice: true });
    expect(patchParams({ maxDiscountPct: 15 }, { fullPrice: true })).toEqual({ maxDiscountPct: 15, fullPrice: true });
  });

  it('el tope da el precio más bajo para el comprador', () => {
    expect(capPrice(489_631, 15)).toBe(416_187);
    expect(capPrice(489_631, null)).toBeNull();
    expect(discountOf(489_631, 416_187)).toBe(15);
  });
});

describe('parámetros de promoción: el tope en cada oferta', () => {
  it('el descuento propio que pide más que el tope entra al tope', () => {
    const free = decideOwnDiscount({ eco: eco({ listPrice: list }), targetMarginPct: 25, floorMarginPct: 10 });
    if (!free.in) throw new Error();
    expect(free.discountPct).toBeGreaterThan(20);
    const capped = decideOwnDiscount({ eco: eco({ listPrice: list }), targetMarginPct: 25, floorMarginPct: 10, maxDiscountPct: 15 });
    if (!capped.in) throw new Error();
    expect(capped.discountPct).toBeLessThanOrEqual(15);
    expect(capped.discountPct).toBeGreaterThan(14.9);
    expect(capped.price).toBeGreaterThanOrEqual(capPrice(list, 15)!);
    expect(capped.note).toContain('tope de descuento');
    // Un tope menor que el mínimo del canal: sin descuento propio.
    expect(decideOwnDiscount({ eco: eco({ listPrice: list }), targetMarginPct: 25, floorMarginPct: 10, maxDiscountPct: 3 })).toMatchObject({ in: false, reason: 'OVER_CAP' });
  });

  it('una campaña que exige bajar más que el tope queda afuera; la que no, entra sin pasar el tope', () => {
    const lowest = capPrice(list, 15)!;
    // El canal pide 30 % o más: supera el tope.
    const hard = decideCampaign({ eco: eco({ listPrice: list }), invite: invite({ maxPrice: Math.round(list * 0.7), minPrice: 1000 }), targetMarginPct: 10, floorMarginPct: 10, maxDiscountPct: 15 });
    expect(hard).toMatchObject({ in: false, reason: 'OVER_CAP' });
    if (hard.in) throw new Error();
    expect(hard.text).toContain('Supera el tope de descuento');
    // El canal acepta desde 5 %: entra al precio del tope, no al de la rentabilidad buscada.
    const soft = decideCampaign({ eco: eco({ listPrice: list }), invite: invite({ maxPrice: Math.round(list * 0.95), minPrice: 1000 }), targetMarginPct: 10, floorMarginPct: 10, maxDiscountPct: 15 });
    expect(soft).toMatchObject({ in: true, price: lowest });
    // Al precio que pone el canal.
    expect(decideCampaign({ eco: eco({ listPrice: list }), invite: invite({ join: 'accept', price: Math.round(list * 0.7) }), targetMarginPct: 10, floorMarginPct: 10, maxDiscountPct: 15 })).toMatchObject({ in: false, reason: 'OVER_CAP' });
    // Por cantidad.
    expect(decideVolume({ eco: eco({ listPrice: list }), effectivePct: 33.33, channelPct: null, floorMarginPct: 10, targetMarginPct: 10, maxDiscountPct: 15 })).toMatchObject({ in: false, reason: 'OVER_CAP' });
  });

  it('lo que ya está en el canal no se saca: se avisa', () => {
    const d = decideCampaign({ eco: eco({ listPrice: list }), invite: invite({ status: 'active', price: Math.round(list * 0.7) }), targetMarginPct: 10, floorMarginPct: 10, maxDiscountPct: 15 });
    expect(d).toMatchObject({ in: true });
    if (!d.in) throw new Error();
    expect(d.note).toContain('supera el tope de descuento');
  });
});

const url = process.env.TEST_DATABASE_URL;
const COST = 100_000;
const ecoOf = (plan: 0 | 12, listPrice: number | null = null) => ({ cost: COST, params: PRICING_DEFAULTS, plan, listPrice });
// Publicado con 75 % de rentabilidad.
const listOf = (plan: 0 | 12) => priceForMargin(ecoOf(plan), 75)!;

describe.skipIf(!url)('parámetros de promoción en la base', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }), transactionOptions: TRANSACTION_OPTIONS });
  const now = new Date('2026-12-01T15:00:00Z');
  const day = (n: number) => new Date(now.getTime() + n * 86_400_000);
  let accountId = '';
  let productId = '';
  let flat = '';
  let twelve = '';

  afterAll(async () => {
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe(
      'TRUNCATE promotion_brand_params, sales, publication_visit_days, promotion_logs, promotion_slot_items, promotion_slots, promotion_events, channel_promotion_items, promotion_options, product_promotions, promotion_settings, listing_families, channel_copies, channel_sync_changes, price_decisions, publications, products, stores, channels, accounts, users CASCADE',
    );
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Prueba' } })).id;
    const storeId = (await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA' } })).id;
    const v = { sku: 'KS-1', measure: 'STD' };
    productId = (await db.product.create({ data: { accountId, name: 'Conjunto KS-1', brand: 'KS', replacementCost: COST, variants: { create: [{ ...v, position: 0 }] } } })).id;
    const pub = async (code: string, plan: 0 | 12, mainOptionId: string | null) => {
      const p = await db.publication.create({ data: { productId, storeId, externalId: code, title: 'Conjunto', mainOptionId, price: listOf(plan), installments: plan, discount: 0, channelStatus: 'ACTIVE' } });
      await db.channelCopy.create({ data: { publicationId: p.id, readAt: now, status: 'ACTIVE', installments: plan, price: listOf(plan), discount: 0, details: { skus: [v.sku] } } });
      return p.id;
    };
    flat = await pub('MLA1', 0, null);
    twelve = await pub('MLA2', 12, flat);
    await db.productPromotion.create({ data: { productId, mode: 'AUTO', lifecycle: 'GROWING', manual: ['lifecycle'] } });
    // Una campaña que exige 30 % o más de descuento.
    for (const [id, plan] of [[flat, 0], [twelve, 12]] as const) {
      await db.channelPromotionItem.create({
        data: { publicationId: id, group: 'DEAL:P-1', ref: JSON.stringify(['DEAL', 'P-1', null]), type: 'DEAL', name: 'HOT SALE', kind: 'Campaña tradicional', status: 'invited', join: 'price', start: day(10), finish: day(17), deadline: day(9), maxPrice: Math.round(listOf(plan) * 0.7), minPrice: 1000, listPrice: listOf(plan), seenAt: now },
      });
    }
  });

  const inside = (v: Awaited<ReturnType<typeof previewPlan>>) => v.slots.flatMap((s) => s.items.filter((i) => i.price !== null).map((i) => ({ ...i, slot: s.name })));

  it('la vista previa muestra el precio de cada forma de cobro; sin tope, el descuento grande espera confirmación', async () => {
    const v = await previewPlan(db, { accountId, productId, now });
    expect(v.params.maxDiscountPct).toEqual({ value: null, from: null });
    const own = inside(v).filter((i) => i.slot === 'Descuento propio');
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((i) => i.discountPct! > 20 && i.big)).toBe(true);
    expect(v.toConfirm).toBeGreaterThan(0);
    // No guardó nada.
    expect(await db.promotionSlot.count()).toBe(0);
  });

  it('con tope de 15 % en el producto, ninguna franja baja el precio más que eso y la campaña que pide más queda afuera', async () => {
    // Probando sin guardar.
    const tried = await previewPlan(db, { accountId, productId, params: { maxDiscountPct: 15 }, now });
    expect(tried.params.maxDiscountPct).toEqual({ value: 15, from: 'producto' });
    expect((await db.productPromotion.findUniqueOrThrow({ where: { productId } })).params).toEqual({});

    await saveProductParams(db, { accountId, productId, patch: { maxDiscountPct: 15 }, userId: null });
    const v = await previewPlan(db, { accountId, productId, now });
    const prices = inside(v);
    expect(prices.length).toBeGreaterThan(0);
    for (const i of prices) expect(i.price!).toBeGreaterThanOrEqual(capPrice(i.listPrice, 15)!);
    expect(prices.every((i) => !i.big)).toBe(true);
    expect(v.toConfirm).toBe(0);
    const hot = v.slots.find((s) => s.name === 'HOT SALE')!;
    expect(hot.items.every((i) => i.state === 'OUT' && i.reason === 'OVER_CAP')).toBe(true);

    await generatePlan(db, { accountId, productId, now });
    const items = await db.promotionSlotItem.findMany({ where: { slot: { productId } }, include: { slot: true, publication: { select: { price: true } } } });
    for (const i of items.filter((x) => x.price !== null && x.state !== 'OUT')) expect(Number(i.price)).toBeGreaterThanOrEqual(capPrice(Number(i.publication.price), 15)!);
    expect(items.filter((i) => i.slot.name === 'HOT SALE').every((i) => i.reason === 'OVER_CAP')).toBe(true);
    const grid = (await loadProductGrid(db, accountId, productId, now))!;
    expect(grid.params.maxDiscountPct).toEqual({ value: 15, from: 'producto' });
  });

  it('el producto hereda de su marca y de la cuenta, y con null vuelve a heredar', async () => {
    await saveAccountParams(db, { accountId, patch: { maxDiscountPct: 30 }, userId: null });
    expect((await previewPlan(db, { accountId, productId, now })).params.maxDiscountPct).toEqual({ value: 30, from: 'cuenta' });
    await saveBrandParams(db, { accountId, brand: ' ks ', patch: { maxDiscountPct: 20, floorMarginPct: 12 }, userId: null });
    const byBrand = (await previewPlan(db, { accountId, productId, now })).params;
    expect(byBrand.maxDiscountPct).toEqual({ value: 20, from: 'marca' });
    expect(byBrand.floorMarginPct).toEqual({ value: 12, from: 'marca' });
    await saveProductParams(db, { accountId, productId, patch: { maxDiscountPct: 15 }, userId: null });
    expect((await previewPlan(db, { accountId, productId, now })).params.maxDiscountPct).toEqual({ value: 15, from: 'producto' });
    await saveProductParams(db, { accountId, productId, patch: { maxDiscountPct: null }, userId: null });
    expect((await previewPlan(db, { accountId, productId, now })).params.maxDiscountPct).toEqual({ value: 20, from: 'marca' });
    // La marca sin parámetros se borra.
    await saveBrandParams(db, { accountId, brand: 'KS', patch: { maxDiscountPct: null, floorMarginPct: null }, userId: null });
    expect(await db.promotionBrandParams.count()).toBe(0);
  });

  it('precio lleno: sin descuento propio', async () => {
    await saveProductParams(db, { accountId, productId, patch: { fullPrice: true }, userId: null });
    const v = await previewPlan(db, { accountId, productId, now });
    const own = v.slots.filter((s) => s.kind === 'OWN_DISCOUNT');
    expect(own.length).toBeGreaterThan(0);
    expect(own.every((s) => s.items.every((i) => i.state === 'OUT' && i.reason === 'FULL_PRICE'))).toBe(true);
    await generatePlan(db, { accountId, productId, now });
    expect(await dueActions(db, { accountId, joinLeadDays: 3, now })).toEqual([]);
  });

  it('sin tope, un descuento de más de 20 % no se manda hasta que una persona lo confirma', async () => {
    await generatePlan(db, { accountId, productId, now });
    const waiting = await pendingConfirmations(db, { accountId, now });
    expect(waiting.length).toBeGreaterThan(0);
    expect(waiting.every((w) => w.discountPct! > 20)).toBe(true);
    // Ni la corrida ni pedirlo a mano lo mandan.
    expect((await dueActions(db, { accountId, joinLeadDays: 3, now })).filter((d) => d.kind === 'OWN_DISCOUNT')).toEqual([]);
    expect((await dueActions(db, { accountId, joinLeadDays: 3, now, force: true, itemIds: waiting.map((w) => w.itemId) }))).toEqual([]);
    expect((await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now })).done).toEqual([]);
    // Confirmado, entra. Y al rearmar con el mismo precio no vuelve a pedirla.
    const today = waiting.filter((w) => w.start <= now);
    expect(await confirmBigDiscounts(db, { accountId, itemIds: today.map((w) => w.itemId), now })).toBe(today.length);
    expect((await dueActions(db, { accountId, joinLeadDays: 3, now })).filter((d) => d.kind === 'OWN_DISCOUNT').length).toBe(today.length);
    await generatePlan(db, { accountId, productId, now });
    expect((await pendingConfirmations(db, { accountId, now })).filter((w) => w.start <= now)).toEqual([]);
  });
});
