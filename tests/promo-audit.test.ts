import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { PRICING_DEFAULTS } from '@/domain/pricing';
import { decideCampaign, marginAt, ownDiscountTooSmall, priceForMargin, type Invite, type OptionEconomics } from '@/domain/promo/entry';
import { capPrice, resolveParams } from '@/domain/promo/params';
import { TRANSACTION_OPTIONS } from '@/lib/transaction-options';

// Los huecos que encontró la auditoría de Promociones, cada uno con su caso. El canal está simulado: lo que se
// manda queda anotado en sent. Datos inventados.

const sent: { what: string; publicationId: string; value: unknown }[] = [];

vi.mock('@/lib/channel-push', () => ({
  PushError: class PushError extends Error {},
  pushDrafts: async (db: PrismaClient, args: { publicationId: string }) => {
    const p = await db.publication.findUniqueOrThrow({ where: { id: args.publicationId }, select: { discount: true } });
    sent.push({ what: 'discount', publicationId: args.publicationId, value: Number(p.discount) });
    await db.channelCopy.update({ where: { publicationId: args.publicationId }, data: { discount: p.discount } });
    return { sent: ['discount'], rejected: [], confirmed: true, campaigns: [] };
  },
}));
vi.mock('@/lib/channel-campaigns', () => ({
  CampaignError: class CampaignError extends Error {},
  sendCampaignNow: async (_db: PrismaClient, args: { publicationId: string; choice: { action: string; price: number | null } }) => {
    sent.push({ what: args.choice.action, publicationId: args.publicationId, value: args.choice.price });
    return { ok: true };
  },
}));

const params = { ...PRICING_DEFAULTS, shipping: 0 };
const eco = (over: Partial<OptionEconomics> = {}): OptionEconomics => ({ cost: 10_000, params, plan: 0, listPrice: null, ...over });

describe('auditoría de promociones: las reglas', () => {
  it('una campaña con precio elegido por la app nunca entra dejando menos que el piso', () => {
    const list = priceForMargin(eco(), 60)!;
    const invite: Invite = { status: 'invited', join: 'price', price: null, minPrice: 1000, maxPrice: list - 1, channelPct: null, listPrice: list };
    // La franja quedó con una rentabilidad buscada de 5 % y el piso es de 10 %.
    const d = decideCampaign({ eco: eco({ listPrice: list }), invite, targetMarginPct: 5, floorMarginPct: 10 });
    if (!d.in) throw new Error('tenía que entrar al piso');
    expect(d.marginPct).toBeGreaterThanOrEqual(10);
    expect(marginAt(eco({ listPrice: list }), d.price)!).toBeGreaterThanOrEqual(10);
  });

  it('un descuento propio de 5 % justo no se manda: el canal pide más de 5 %', () => {
    expect(ownDiscountTooSmall(100_000, 5)).toBe(true);
    expect(ownDiscountTooSmall(100_000, 4.99)).toBe(true);
    expect(ownDiscountTooSmall(100_000, 5.01)).toBe(false);
  });

  it('si el piso de un nivel queda arriba de la rentabilidad saludable de otro, se avisa', () => {
    const r = resolveParams({ account: {}, accountThresholds: { healthyMarginPct: 20, floorMarginPct: 10 }, brand: { floorMarginPct: 30 }, product: null });
    expect(r.floorMarginPct.value).toBe(20);
    expect(r.floorNote).toContain('30');
    expect(resolveParams({ account: {}, accountThresholds: { healthyMarginPct: 20, floorMarginPct: 10 }, brand: null, product: null }).floorNote).toBeNull();
  });
});

const url = process.env.TEST_DATABASE_URL;
const COST = 100_000;
const ecoOf = (plan: 0 | 12, listPrice: number | null = null) => ({ cost: COST, params: PRICING_DEFAULTS, plan, listPrice });
const listOf = (plan: 0 | 12, margin = 45) => priceForMargin(ecoOf(plan), margin)!;

describe.skipIf(!url)('auditoría de promociones en la base', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }), transactionOptions: TRANSACTION_OPTIONS });
  const now = new Date('2026-12-01T15:00:00Z');
  const later = new Date(now.getTime() + 3_600_000);
  const day = (n: number) => new Date(now.getTime() + n * 86_400_000);
  let accountId = '';
  let productId = '';
  let flat = '';
  let twelve = '';

  afterAll(async () => {
    await db.$disconnect();
  });

  const setPrice = async (margin: number) => {
    for (const [id, plan] of [[flat, 0], [twelve, 12]] as const) {
      await db.publication.update({ where: { id }, data: { price: listOf(plan, margin) } });
      await db.channelCopy.update({ where: { publicationId: id }, data: { price: listOf(plan, margin) } });
    }
  };
  const ownItems = () => db.promotionSlotItem.findMany({ where: { slot: { productId, kind: 'OWN_DISCOUNT', start: { lte: later }, finish: { gt: later } } }, orderBy: { publicationId: 'asc' } });

  beforeEach(async () => {
    sent.length = 0;
    await db.$executeRawUnsafe(
      'TRUNCATE promotion_runs, promotion_brand_params, sales, publication_visit_days, promotion_logs, promotion_slot_items, promotion_slots, promotion_events, channel_promotion_items, promotion_options, product_promotions, promotion_settings, listing_families, channel_copies, channel_sync_changes, price_decisions, publications, products, stores, channels, accounts, users CASCADE',
    );
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Prueba' } })).id;
    const storeId = (await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA' } })).id;
    const v = { sku: 'AB-1', measure: 'STD' };
    productId = (await db.product.create({ data: { accountId, name: 'Conjunto AB-1', brand: 'Ábaco  Sur', replacementCost: COST, variants: { create: [{ ...v, position: 0 }] } } })).id;
    const pub = async (code: string, plan: 0 | 12, mainOptionId: string | null) => {
      const p = await db.publication.create({ data: { productId, storeId, externalId: code, title: 'Conjunto', mainOptionId, price: listOf(plan), installments: plan, discount: 0, channelStatus: 'ACTIVE' } });
      await db.channelCopy.create({ data: { publicationId: p.id, readAt: now, status: 'ACTIVE', installments: plan, price: listOf(plan), discount: 0, details: { skus: [v.sku] } } });
      return p.id;
    };
    flat = await pub('MLA1', 0, null);
    twelve = await pub('MLA2', 12, flat);
    await db.productPromotion.create({ data: { productId, mode: 'AUTO', lifecycle: 'GROWING', manual: ['lifecycle'] } });
  });

  const turnOn = async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue } = await import('@/lib/promo/apply');
    await generatePlan(db, { accountId, productId, now });
    const r = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(r.done.filter((d) => d.ok && d.action === 'ON' && d.kind === 'OWN_DISCOUNT')).toHaveLength(2);
    sent.length = 0;
  };

  it('si al volver a mirar antes de mandar queda un descuento grande, no se manda: espera confirmación', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue, pendingConfirmations } = await import('@/lib/promo/apply');
    await generatePlan(db, { accountId, productId, now });
    expect(await pendingConfirmations(db, { accountId, now })).toEqual([]);
    // Sube el precio publicado sin que se rearme el almanaque: la misma receta ahora pide más de 20 % de descuento.
    await setPrice(80);
    const r = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(sent).toEqual([]);
    expect(r.done).toEqual([]);
    expect((await pendingConfirmations(db, { accountId, now })).length).toBeGreaterThan(0);
  });

  it('un descuento prendido que queda bajo el piso por un cambio de precio se saca, y vuelve cuando vuelve a cumplir', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue, dueActions } = await import('@/lib/promo/apply');
    await turnOn();
    // Baja el precio publicado: el mismo % ahora deja menos que el piso de 10 %, y la receta ya no da para un descuento.
    await setPrice(20);
    await generatePlan(db, { accountId, productId, now: later });
    const marked = await ownItems();
    expect(marked.every((i) => i.state === 'ON' && i.reason === 'BELOW_FLOOR')).toBe(true);
    const due = await dueActions(db, { accountId, joinLeadDays: 3, now: later });
    expect(due.map((d) => d.action)).toEqual(['OFF', 'OFF']);
    expect(due[0].why).toContain('menos que el piso');
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: later });
    expect(sent.map((s) => s.value)).toEqual([0, 0]);
    expect((await ownItems()).every((i) => i.state === 'OUT' && i.appliedAt === null)).toBe(true);
    // Vuelve el precio: las reglas lo meten de nuevo.
    await setPrice(45);
    await generatePlan(db, { accountId, productId, now: later });
    expect((await ownItems()).every((i) => i.state === 'PLANNED')).toBe(true);
  });

  it('un descuento prendido que pasa el tope nuevo entra de nuevo al tope; uno que sigue cumpliendo no se toca', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue, dueActions } = await import('@/lib/promo/apply');
    const { saveProductParams } = await import('@/lib/promo/params');
    await turnOn();
    // Sin cambios, rearmar no mueve nada.
    await generatePlan(db, { accountId, productId, now: later });
    expect(await dueActions(db, { accountId, joinLeadDays: 3, now: later })).toEqual([]);
    const before = await ownItems();
    expect(Number(before[0].discountPct)).toBeGreaterThan(8);
    await saveProductParams(db, { accountId, productId, patch: { maxDiscountPct: 8 }, userId: null });
    await generatePlan(db, { accountId, productId, now: later });
    const replanned = await ownItems();
    expect(replanned.every((i) => i.state === 'PLANNED' && Number(i.discountPct) <= 8)).toBe(true);
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: later });
    expect(sent).toHaveLength(2);
    for (const i of await ownItems()) {
      expect(i.state).toBe('ON');
      const plan = i.publicationId === flat ? 0 : 12;
      expect(Number(i.price)).toBeGreaterThanOrEqual(capPrice(listOf(plan), 8)!);
    }
  });

  it('con precio lleno, el descuento propio que ya estaba prendido se saca', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue } = await import('@/lib/promo/apply');
    const { saveProductParams } = await import('@/lib/promo/params');
    await turnOn();
    await saveProductParams(db, { accountId, productId, patch: { fullPrice: true }, userId: null });
    await generatePlan(db, { accountId, productId, now: later });
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: later });
    expect(sent.map((s) => s.value)).toEqual([0, 0]);
    expect((await ownItems()).every((i) => i.state === 'OUT' && i.reason === 'FULL_PRICE')).toBe(true);
  });

  it('un tramo que espera confirmación no deja vivo el descuento anterior', async () => {
    const { dueActions } = await import('@/lib/promo/apply');
    const slot = (start: Date, finish: Date) => db.promotionSlot.create({ data: { accountId, productId, layer: 'BASE', kind: 'OWN_DISCOUNT', name: 'Descuento propio', start, finish, targetMarginPct: 25 } });
    const old = await slot(day(-10), new Date(now.getTime() - 60_000));
    const next = await slot(new Date(now.getTime() - 60_000), day(10));
    await db.promotionSlotItem.create({ data: { slotId: old.id, publicationId: flat, state: 'ON', discountPct: 10, price: 1, appliedAt: day(-10) } });
    const waiting = await db.promotionSlotItem.create({ data: { slotId: next.id, publicationId: flat, state: 'PLANNED', discountPct: 30, price: 1, confirmNeeded: true } });
    expect((await dueActions(db, { accountId, joinLeadDays: 3, now })).map((d) => d.action)).toEqual(['OFF']);
    // Confirmado, el nuevo reemplaza al anterior sin apagarlo antes.
    await db.promotionSlotItem.update({ where: { id: waiting.id }, data: { confirmNeeded: false } });
    expect((await dueActions(db, { accountId, joinLeadDays: 3, now })).map((d) => d.action)).toEqual(['ON']);
  });

  it('confirmar un descuento grande vale para ese producto y para el precio que se vio', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { confirmBigDiscounts, pendingConfirmations } = await import('@/lib/promo/apply');
    await setPrice(80);
    await generatePlan(db, { accountId, productId, now });
    const waiting = await pendingConfirmations(db, { accountId, now });
    expect(waiting.length).toBeGreaterThan(0);
    const ids = waiting.map((w) => w.itemId);
    expect(await confirmBigDiscounts(db, { accountId, productIds: ['otro-producto'], itemIds: ids, now })).toBe(0);
    // La persona vio un precio más alto que el de ahora: no se confirma.
    expect(await confirmBigDiscounts(db, { accountId, productIds: [productId], itemIds: ids, seen: Object.fromEntries(waiting.map((w) => [w.itemId, w.price! + 1000])), now })).toBe(0);
    expect(await confirmBigDiscounts(db, { accountId, productIds: [productId], itemIds: ids, seen: Object.fromEntries(waiting.map((w) => [w.itemId, w.price])), now })).toBe(ids.length);
  });

  it('una franja de las reglas que se saca y se vuelve a poner sigue siendo de las reglas', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { cancelSlot } = await import('@/lib/promo/manual');
    await generatePlan(db, { accountId, productId, now });
    const slot = await db.promotionSlot.findFirstOrThrow({ where: { productId, kind: 'OWN_DISCOUNT' }, orderBy: { start: 'asc' } });
    await cancelSlot(db, { accountId, slotId: slot.id, cancelled: true, userId: null, now });
    expect((await db.promotionSlot.findUniqueOrThrow({ where: { id: slot.id } })).source).toBe('MANUAL');
    await cancelSlot(db, { accountId, slotId: slot.id, cancelled: false, userId: null, now });
    expect((await db.promotionSlot.findUniqueOrThrow({ where: { id: slot.id } })).source).toBe('PLAN');
  });

  it('volver a decidir un casillero de una franja a mano lo deja por entrar con su precio', async () => {
    const { putBack } = await import('@/lib/promo/apply');
    const slot = await db.promotionSlot.create({ data: { accountId, productId, layer: 'BASE', kind: 'OWN_DISCOUNT', name: 'Descuento propio', start: day(-1), finish: day(10), targetMarginPct: 25, source: 'MANUAL' } });
    const item = await db.promotionSlotItem.create({ data: { slotId: slot.id, publicationId: flat, state: 'FAILED', reason: 'REJECTED', reasonText: 'x', discountPct: 10, price: Math.round(listOf(0) * 0.9), fixed: true } });
    expect(await putBack(db, { accountId, itemIds: [item.id], now })).toBe(1);
    const after = await db.promotionSlotItem.findUniqueOrThrow({ where: { id: item.id } });
    expect(after.state).toBe('PLANNED');
    expect(Number(after.discountPct)).toBe(10);
  });

  it('el producto que quedó por rearmar lo rearma la corrida, y la marca se compara sin acentos ni espacios de más', async () => {
    const { generatePlan, replanChangedPrices } = await import('@/lib/promo/plan');
    const { brandKey } = await import('@/domain/promo/params');
    await generatePlan(db, { accountId, productId, now });
    expect(await replanChangedPrices(db, { accountId, now: later })).toBe(0);
    await db.productPromotion.update({ where: { productId }, data: { replanAt: now } });
    expect(await replanChangedPrices(db, { accountId, now: later })).toBe(1);
    expect((await db.productPromotion.findUniqueOrThrow({ where: { productId } })).replanAt).toBeNull();
    expect(brandKey('abaco sur')).toBe(brandKey('Ábaco  Sur'));
  });

  it('la vista previa muestra una franja armada a mano como está guardada, sin volver a decidirla', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { previewPlan } = await import('@/lib/promo/preview');
    await generatePlan(db, { accountId, productId, now });
    const slot = await db.promotionSlot.findFirstOrThrow({ where: { productId, kind: 'OWN_DISCOUNT' }, orderBy: { start: 'asc' }, include: { items: true } });
    await db.promotionSlot.update({ where: { id: slot.id }, data: { source: 'MANUAL' } });
    await db.promotionSlotItem.update({ where: { id: slot.items.find((i) => i.publicationId === flat)!.id }, data: { price: 123_456, fixed: true } });
    const v = await previewPlan(db, { accountId, productId, now });
    const shown = v.slots.find((s) => s.start.getTime() === slot.start.getTime() && s.kind === 'OWN_DISCOUNT')!;
    expect(shown.items.find((i) => i.publicationId === flat)!.price).toBe(123_456);
  });

  it('al pasar a Automático con precio lleno, el descuento propio que ya tiene se pregunta', async () => {
    const { adoptExisting, modeConflicts } = await import('@/lib/promo/mode');
    const { saveProductParams } = await import('@/lib/promo/params');
    await db.productPromotion.update({ where: { productId }, data: { mode: 'MANUAL' } });
    await db.publication.update({ where: { id: flat }, data: { discount: 10 } });
    await db.channelCopy.update({ where: { publicationId: flat }, data: { discount: 10 } });
    expect((await adoptExisting(db, { accountId, productId, now })).adopted).toBe(1);
    expect(await modeConflicts(db, { accountId, productId, now })).toEqual([]);
    await saveProductParams(db, { accountId, productId, patch: { fullPrice: true }, userId: null });
    const conflicts = await modeConflicts(db, { accountId, productId, now });
    expect(conflicts).toHaveLength(1);
    expect(conflicts[0].kind).toBe('OWN_DISCOUNT');
  });
});
