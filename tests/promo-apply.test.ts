import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { PRICING_DEFAULTS } from '@/domain/pricing';
import { priceForMargin } from '@/domain/promo/entry';
import { TRANSACTION_OPTIONS } from '@/lib/transaction-options';

// Prender y apagar según el almanaque, con el canal simulado: lo que se manda
// queda anotado en sent. Datos inventados.

const sent: { what: string; publicationId: string; value: unknown }[] = [];
let reject: ((what: string, publicationId: string, price?: number | null) => string | null) | null = null;

vi.mock('@/lib/channel-push', () => ({
  PushError: class PushError extends Error {},
  pushDrafts: async (db: PrismaClient, args: { publicationId: string }) => {
    const p = await db.publication.findUniqueOrThrow({ where: { id: args.publicationId }, select: { discount: true } });
    const why = reject?.('discount', args.publicationId) ?? null;
    if (why) return { sent: [], rejected: [{ field: 'discount', message: why }], confirmed: false, campaigns: [] };
    sent.push({ what: 'discount', publicationId: args.publicationId, value: Number(p.discount) });
    await db.channelCopy.update({ where: { publicationId: args.publicationId }, data: { discount: p.discount } });
    return { sent: ['discount'], rejected: [], confirmed: true, campaigns: [] };
  },
}));
vi.mock('@/lib/channel-campaigns', () => ({
  CampaignError: class CampaignError extends Error {},
  sendCampaignNow: async (_db: PrismaClient, args: { publicationId: string; choice: { action: string; price: number | null; stock?: number | null } }) => {
    const why = reject?.(args.choice.action, args.publicationId, args.choice.price) ?? null;
    if (why) return { ok: false, error: why };
    sent.push({ what: args.choice.action, publicationId: args.publicationId, value: args.choice.stock ? { price: args.choice.price, stock: args.choice.stock } : args.choice.price });
    return { ok: true };
  },
  // Solo la campaña tradicional deja cambiar el precio sin salir.
  canRepriceCampaign: (_kind: string, ref: string) => (JSON.parse(ref) as string[])[0] === 'DEAL',
  repriceCampaignNow: async (_db: PrismaClient, args: { publicationId: string; price: number }) => {
    const why = reject?.('reprice', args.publicationId, args.price) ?? null;
    if (why) return { ok: false, error: why };
    sent.push({ what: 'reprice', publicationId: args.publicationId, value: args.price });
    return { ok: true };
  },
}));

const url = process.env.TEST_DATABASE_URL;
const COST = 100_000;
const eco = (plan: 0 | 12, listPrice: number | null = null) => ({ cost: COST, params: PRICING_DEFAULTS, plan, listPrice });
// Publicado con margen de sobra: el descuento que deja la rentabilidad de la base pasa el 5 % que acepta el canal.
const listOf = (plan: 0 | 12) => priceForMargin(eco(plan), 45)!;

describe.skipIf(!url)('promociones: prender y apagar según el almanaque', () => {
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
    sent.length = 0;
    reject = null;
    await db.$executeRawUnsafe(
      'TRUNCATE sales, publication_visit_days, promotion_logs, promotion_slot_items, promotion_slots, promotion_events, channel_promotion_items, promotion_options, product_promotions, promotion_settings, listing_families, channel_copies, channel_sync_changes, price_decisions, publications, products, stores, channels, accounts, users CASCADE',
    );
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Prueba' } })).id;
    const storeId = (await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA' } })).id;
    const v = { sku: 'SP-9-00', measure: 'STD' };
    productId = (await db.product.create({ data: { accountId, name: 'Subconjunto SP-9', replacementCost: COST, variants: { create: [{ ...v, position: 0 }] } } })).id;
    const pub = async (code: string, plan: 0 | 12, mainOptionId: string | null) => {
      const p = await db.publication.create({ data: { productId, storeId, externalId: code, title: 'Subconjunto', mainOptionId, price: listOf(plan), installments: plan, discount: 0, channelStatus: 'ACTIVE' } });
      await db.channelCopy.create({ data: { publicationId: p.id, readAt: now, status: 'ACTIVE', installments: plan, price: listOf(plan), discount: 0, details: { skus: [v.sku] } } });
      return p.id;
    };
    flat = await pub('MLA1', 0, null);
    twelve = await pub('MLA2', 12, flat);
    // El almanaque lo arman las reglas: el producto está en Automático.
    await db.productPromotion.create({ data: { productId, mode: 'AUTO', lifecycle: 'GROWING', manual: ['lifecycle'] } });
  });

  // Una invitación a una campaña tradicional que empieza en 10 días, con un tope que deja 16 % en cada forma de cobro.
  const invite = async (publicationId: string, plan: 0 | 12, over: object = {}) =>
    db.channelPromotionItem.create({
      data: {
        publicationId,
        group: 'DEAL:P-1',
        ref: JSON.stringify(['DEAL', 'P-1', null]),
        type: 'DEAL',
        name: 'HOT SALE',
        kind: 'Campaña tradicional',
        status: 'invited',
        join: 'price',
        start: day(10),
        finish: day(17),
        deadline: day(9),
        maxPrice: priceForMargin(eco(plan, listOf(plan)), 16),
        listPrice: listOf(plan),
        seenAt: now,
        ...over,
      },
    });

  it('la base se prende el día que empieza, por forma de cobro, y al terminar el tramo pasa al siguiente sin apagarse', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue, dueActions } = await import('@/lib/promo/apply');
    await generatePlan(db, { accountId, productId, now });
    const due = await dueActions(db, { accountId, joinLeadDays: 3, now });
    expect(due.map((d) => [d.externalId, d.action, d.kind])).toEqual([
      ['MLA1', 'ON', 'OWN_DISCOUNT'],
      ['MLA2', 'ON', 'OWN_DISCOUNT'],
    ]);
    const r = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(r.done.map((d) => [d.externalId, d.ok, d.state])).toEqual([
      ['MLA1', true, 'ON'],
      ['MLA2', true, 'ON'],
    ]);
    // Cada una con su descuento: el que deja la rentabilidad del tramo con sus cuotas.
    expect(sent.map((s) => s.what)).toEqual(['discount', 'discount']);
    for (const s of sent) expect(s.value).toBeGreaterThanOrEqual(5);
    const item = await db.promotionSlotItem.findFirstOrThrow({ where: { publicationId: flat, state: 'ON' } });
    expect(item.appliedAt).toEqual(now);
    expect(item.measureAt).toEqual(day(7));
    expect(Number((await db.publication.findUniqueOrThrow({ where: { id: flat } })).discount)).toBe(sent[0].value);
    const logs = await db.promotionLog.findMany({ where: { publicationId: flat } });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatchObject({ kind: 'ON', auto: true });
    expect(logs[0].text).toContain('Se prendió descuento propio');
    // Volver a correr no manda nada.
    sent.length = 0;
    expect((await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now })).done).toEqual([]);
    // A los 14 días empieza el tramo siguiente: se manda el nuevo y el anterior queda terminado sin apagarlo aparte.
    const next = day(14);
    const second = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: next });
    expect(second.done.every((d) => d.action === 'ON' && d.ok)).toBe(true);
    expect(sent.map((s) => s.what)).toEqual(['discount', 'discount']);
  });

  it('reiniciar la base: si cambia la rentabilidad, corta el tramo en curso y el descuento nuevo reemplaza al anterior sin apagarlo', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue } = await import('@/lib/promo/apply');
    const { savePromoSettings } = await import('@/lib/promo/settings');
    // El techo de la cuenta, 25 %: la base arranca ahí.
    await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: 25 });
    await generatePlan(db, { accountId, productId, now });
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    const before = sent.map((s) => s.value);
    sent.length = 0;
    const later = new Date(now.getTime() + 3_600_000);
    // Con las mismas reglas no hay nada que cortar.
    expect(await generatePlan(db, { accountId, productId, now: later, restartBase: true })).toMatchObject({ restarted: false });
    // Cambia el techo de la cuenta, y con él la rentabilidad de la base: sin reiniciar, el tramo en curso sigue como está.
    await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: 21 });
    expect(await generatePlan(db, { accountId, productId, now: later, preview: true })).toMatchObject({ restarted: false });
    // Con solo mostrar, lo dice y no guarda.
    expect(await generatePlan(db, { accountId, productId, now: later, preview: true, restartBase: true })).toMatchObject({ restarted: true });
    expect(await db.promotionSlot.count({ where: { productId, finish: later } })).toBe(0);
    expect(await generatePlan(db, { accountId, productId, now: later, restartBase: true })).toMatchObject({ restarted: true });
    const slots = await db.promotionSlot.findMany({ where: { productId, layer: 'BASE' }, orderBy: { start: 'asc' } });
    expect(slots[0].finish).toEqual(later);
    expect(slots[1].start).toEqual(later);
    expect(Number(slots[1].targetMarginPct)).toBe(21);
    const r = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: new Date(later.getTime() + 60_000) });
    expect(r.done.map((d) => [d.externalId, d.action, d.ok])).toEqual([
      ['MLA1', 'ON', true],
      ['MLA2', 'ON', true],
    ]);
    // Se mandó el descuento nuevo, más grande, y nunca un 0 para apagar el anterior.
    expect(sent.map((s) => s.what)).toEqual(['discount', 'discount']);
    sent.forEach((s, i) => expect(Number(s.value)).toBeGreaterThan(Number(before[i])));
  });

  it('al cambiar un descuento por otro, si el canal todavía no acepta el nuevo no es un rechazo: se reintenta solo', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue, failedDiscountSwaps, putBack } = await import('@/lib/promo/apply');
    const { savePromoSettings } = await import('@/lib/promo/settings');
    // El techo de la cuenta, 25 %: la base arranca ahí.
    await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: 25 });
    await generatePlan(db, { accountId, productId, now });
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: 21 });
    const later = new Date(now.getTime() + 3_600_000);
    await generatePlan(db, { accountId, productId, now: later, restartBase: true });
    sent.length = 0;
    // El canal sacó el viejo y todavía no toma el nuevo.
    reject = () => 'Mercado Libre no aceptó el descuento: No candidates found for item';
    const first = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: later });
    expect(first.transient).toBe(2);
    expect(await db.promotionSlotItem.count({ where: { state: 'FAILED' } })).toBe(0);
    // El viejo no se apaga mientras el nuevo sigue por entrar.
    expect(first.done.some((d) => d.action === 'OFF')).toBe(false);
    // Pasado el rato, entra.
    reject = null;
    const again = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: new Date(later.getTime() + 11 * 60_000) });
    expect(again.done.map((d) => [d.externalId, d.action, d.ok])).toEqual([
      ['MLA1', 'ON', true],
      ['MLA2', 'ON', true],
    ]);
    // Los que habían quedado como rechazo antes del arreglo se encuentran y se vuelven a decidir.
    const item = await db.promotionSlotItem.findFirstOrThrow({ where: { publicationId: flat, state: 'ON', slot: { finish: { gt: later } } } });
    await db.promotionSlotItem.update({ where: { id: item.id }, data: { state: 'FAILED', reason: 'REJECTED', reasonText: 'Cambió también en Mercado Libre: primero elegí cuál queda.', lastError: 'Cambió también en Mercado Libre: primero elegí cuál queda.', appliedAt: null } });
    const failed = await failedDiscountSwaps(db, { accountId, now: later });
    expect(failed.map((f) => f.externalId)).toEqual(['MLA1']);
    expect(await putBack(db, { accountId, itemIds: failed.map((f) => f.id), now: later })).toBe(1);
    expect((await db.promotionSlotItem.findUniqueOrThrow({ where: { id: item.id } })).state).toBe('PLANNED');
  });

  it('sin tramo siguiente, al terminar se saca el descuento', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue } = await import('@/lib/promo/apply');
    await generatePlan(db, { accountId, productId, now });
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    // Pasa a madurada: la base que seguía se va.
    await db.productPromotion.update({ where: { productId }, data: { lifecycle: 'MATURE' } });
    await generatePlan(db, { accountId, productId, now: day(1) });
    sent.length = 0;
    const off = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: day(14) });
    expect(off.done.map((d) => [d.externalId, d.action, d.state])).toEqual([
      ['MLA1', 'OFF', 'ENDED'],
      ['MLA2', 'OFF', 'ENDED'],
    ]);
    expect(sent).toEqual([
      { what: 'discount', publicationId: flat, value: 0 },
      { what: 'discount', publicationId: twelve, value: 0 },
    ]);
  });

  it('a una campaña se entra unos días antes; la que el canal rechaza queda como no se pudo y no se vuelve a mandar hasta rearmar el almanaque', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue, dueActions, putBack } = await import('@/lib/promo/apply');
    await db.productPromotion.update({ where: { productId }, data: { lifecycle: 'MATURE' } });
    await invite(flat, 0);
    await invite(twelve, 12);
    await generatePlan(db, { accountId, productId, now });
    // Faltan 10 días y la invitación vence en 9: todavía no toca.
    expect(await dueActions(db, { accountId, joinLeadDays: 3, now })).toEqual([]);
    // Un día antes de que venza la invitación, sí.
    const when = day(8);
    reject = (what, id) => (what === 'join' && id === twelve ? 'Item is not eligible' : null);
    const r = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: when });
    expect(r.done.map((d) => [d.externalId, d.ok, d.state])).toEqual([
      ['MLA1', true, 'SCHEDULED'],
      ['MLA2', false, 'FAILED'],
    ]);
    expect(sent).toEqual([{ what: 'join', publicationId: flat, value: priceForMargin(eco(0, listOf(0)), 15) }]);
    // Un rechazo del canal es definitivo: queda como no se pudo, con el motivo, y no se vuelve a mandar.
    const failed = await db.promotionSlotItem.findFirstOrThrow({ where: { publicationId: twelve } });
    expect(failed).toMatchObject({ state: 'FAILED', reason: 'REJECTED', attempts: 1, lastError: 'Item is not eligible', nextTryAt: null });
    let at = when;
    for (let i = 0; i < 3; i++) {
      at = new Date(at.getTime() + 13 * 3_600_000);
      expect((await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: at })).done).toEqual([]);
    }
    expect(await db.promotionSlotItem.findFirstOrThrow({ where: { publicationId: twelve } })).toMatchObject({ state: 'FAILED', attempts: 1 });
    expect(await db.promotionLog.count({ where: { publicationId: twelve, kind: 'ERROR' } })).toBe(1);
    // Al rearmar el almanaque, que es lo que pasa cuando cambia el precio, se vuelve a decidir de cero.
    await generatePlan(db, { accountId, productId, now: at });
    expect(await db.promotionSlotItem.findFirstOrThrow({ where: { publicationId: twelve } })).toMatchObject({ state: 'PLANNED', attempts: 0, lastError: null });
    expect((await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: at })).done.map((d) => [d.externalId, d.state])).toEqual([['MLA2', 'FAILED']]);
    // A mano se vuelve a intentar.
    reject = null;
    expect(await putBack(db, { accountId, itemIds: [failed.id], now: at })).toBe(1);
    const again = await applyDue(db, { accountId, auto: false, userId: null, budgetMs: 60_000, now: at });
    expect(again.done.map((d) => [d.externalId, d.ok])).toEqual([['MLA2', true]]);
  });

  it('antes de prender vuelve a sacar la rentabilidad: si el costo subió y ya no deja el piso, no entra', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue } = await import('@/lib/promo/apply');
    await db.productPromotion.update({ where: { productId }, data: { lifecycle: 'MATURE' } });
    await invite(flat, 0);
    await generatePlan(db, { accountId, productId, now });
    expect(await db.promotionSlotItem.findFirstOrThrow({ where: { publicationId: flat } })).toMatchObject({ state: 'PLANNED' });
    // El costo sube 20 %: al tope del canal ya no llega al piso.
    await db.product.update({ where: { id: productId }, data: { replacementCost: COST * 1.2 } });
    const r = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: day(8) });
    expect(r.done).toEqual([]);
    expect(r.skipped).toHaveLength(1);
    expect(r.skipped[0].why).toContain('menos que el piso');
    expect(sent).toEqual([]);
    expect(await db.promotionSlotItem.findFirstOrThrow({ where: { publicationId: flat } })).toMatchObject({ state: 'OUT', reason: 'BELOW_FLOOR' });
    expect(await db.promotionLog.findFirstOrThrow({ where: { publicationId: flat } })).toMatchObject({ kind: 'SKIP' });
  });

  it('sacar a mano: sale del canal, queda como sacada a mano y el almanaque no la vuelve a meter; una franja que no va no se prende', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue, takeOut } = await import('@/lib/promo/apply');
    const { cancelSlot, saveManualSlot } = await import('@/lib/promo/manual');
    await generatePlan(db, { accountId, productId, now });
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    const item = await db.promotionSlotItem.findFirstOrThrow({ where: { publicationId: twelve, state: 'ON' } });
    sent.length = 0;
    const out = await takeOut(db, { accountId, itemIds: [item.id], why: 'No rinde en 12 cuotas', userId: null, now });
    expect(out.map((o) => [o.externalId, o.ok, o.state])).toEqual([['MLA2', true, 'OUT']]);
    expect(sent).toEqual([{ what: 'discount', publicationId: twelve, value: 0 }]);
    await generatePlan(db, { accountId, productId, now });
    expect(await db.promotionSlotItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ state: 'OUT', reason: 'MANUAL' });
    // Una franja que se decide que no va: no se prende y el almanaque no la vuelve a armar.
    const next = await db.promotionSlot.findFirstOrThrow({ where: { layer: 'BASE', start: { gt: now } }, orderBy: { start: 'asc' } });
    await cancelSlot(db, { accountId, slotId: next.id, cancelled: true, userId: null, now });
    await generatePlan(db, { accountId, productId, now });
    expect(await db.promotionSlot.findUniqueOrThrow({ where: { id: next.id } })).toMatchObject({ cancelled: true, source: 'MANUAL' });
    // Una franja a mano con otra rentabilidad, nunca debajo del piso.
    await expect(saveManualSlot(db, { accountId, input: { productId, slotId: next.id, targetMarginPct: 5 }, now })).rejects.toThrow('piso');
    await saveManualSlot(db, { accountId, input: { productId, slotId: next.id, targetMarginPct: 12 }, now });
    expect(await db.promotionSlot.findUniqueOrThrow({ where: { id: next.id } })).toMatchObject({ cancelled: false, source: 'MANUAL' });
    expect(Number((await db.promotionSlotItem.findFirstOrThrow({ where: { slotId: next.id, publicationId: flat } })).marginPct)).toBeGreaterThanOrEqual(12);
  });

  it('sacar y volver a evaluar: no queda a mano, y vuelve a entrar sola cuando el canal la invita y el precio de las reglas entra', async () => {
    const { generatePlan, evaluateProduct } = await import('@/lib/promo/plan');
    const { applyDue, takeOut } = await import('@/lib/promo/apply');
    const { loadProductPromo } = await import('@/lib/promo/product');
    const { loadPromoSettings } = await import('@/lib/promo/settings');
    await db.productPromotion.update({ where: { productId }, data: { lifecycle: 'MATURE' } });
    await invite(flat, 0);
    await invite(twelve, 12);
    await generatePlan(db, { accountId, productId, now });
    const when = day(8);
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: when });
    const item = await db.promotionSlotItem.findFirstOrThrow({ where: { publicationId: flat, slot: { group: 'DEAL:P-1' } } });
    expect(item.state).toBe('SCHEDULED');
    const look = async (at: Date) => evaluateProduct(db, { promo: (await loadProductPromo(db, accountId, productId))!, settings: await loadPromoSettings(db, accountId), now: at });
    const cell = () => db.promotionSlotItem.findUniqueOrThrow({ where: { id: item.id } });
    sent.length = 0;
    const out = await takeOut(db, { accountId, itemIds: [item.id], why: 'Entra de nuevo con el precio de ahora', userId: null, now: when, reevaluate: true });
    expect(out.map((o) => [o.externalId, o.ok, o.state])).toEqual([['MLA1', true, 'OUT']]);
    expect(sent).toEqual([{ what: 'leave', publicationId: flat, value: expect.anything() }]);
    expect(await cell()).toMatchObject({ state: 'OUT', reason: 'REEVALUATE' });
    expect((await cell()).reasonText).toContain('Vuelve a entrar sola');
    // El canal todavía la muestra adentro, o ya no la invita: sigue afuera, esperando.
    await db.channelPromotionItem.updateMany({ where: { publicationId: flat }, data: { status: 'active' } });
    await look(when);
    expect(await cell()).toMatchObject({ state: 'OUT', reason: 'REEVALUATE' });
    await db.channelPromotionItem.deleteMany({ where: { publicationId: flat } });
    await look(when);
    await generatePlan(db, { accountId, productId, now: when });
    expect(await cell()).toMatchObject({ state: 'OUT', reason: 'REEVALUATE' });
    // La vuelve a invitar, pero pidiendo un precio que deja menos que el piso: sigue esperando, con el motivo.
    await invite(flat, 0, { maxPrice: priceForMargin(eco(0, listOf(0)), 1) });
    await look(when);
    expect(await cell()).toMatchObject({ state: 'OUT', reason: 'REEVALUATE' });
    expect((await cell()).reasonText).toContain('Todavía no vuelve a entrar');
    // Con un rango donde entra el precio de las reglas, queda por entrar y la corrida la manda sola.
    await db.channelPromotionItem.updateMany({ where: { publicationId: flat }, data: { maxPrice: priceForMargin(eco(0, listOf(0)), 16) } });
    await look(when);
    expect(await cell()).toMatchObject({ state: 'PLANNED', reason: null, appliedAt: null, attempts: 0 });
    sent.length = 0;
    const again = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: when });
    expect(again.done.map((d) => [d.externalId, d.ok])).toEqual([['MLA1', true]]);
    expect(sent).toEqual([{ what: 'join', publicationId: flat, value: priceForMargin(eco(0, listOf(0)), 15) }]);
  });

  it('un descuento propio que figura prendido pero una campaña que invita lo frena se muestra afuera, y avisa que no hay promoción vigente', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue } = await import('@/lib/promo/apply');
    const { loadProductGrid } = await import('@/lib/promo/view');
    await generatePlan(db, { accountId, productId, now });
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    const later = new Date(now.getTime() + 3 * 3_600_000);
    const base = async () => (await loadProductGrid(db, accountId, productId, later))!;
    const column = async () => (await base()).columns.find((c) => c.kind === 'OWN_DISCOUNT' && c.cells.some((x) => x.state === 'ON'))!;
    // El canal muestra el descuento: adentro, como siempre.
    await db.channelCopy.updateMany({ data: { discount: 10 } });
    expect((await column()).cells.map((c) => c.label)).toEqual(['Adentro', 'Adentro']);
    expect((await column()).counts).toMatchObject({ in: 2, out: 0 });
    // El canal no lo muestra y una campaña que lo frena invita a la de sin cuotas.
    await db.channelCopy.updateMany({ data: { discount: 0 } });
    await invite(flat, 0, { name: 'NAVIDAD', pausesOwnDiscount: true, start: day(-1), finish: day(9) });
    const col = await column();
    expect(col.cells.map((c) => c.label)).toEqual(['Afuera: lo frena la campaña NAVIDAD', 'Adentro']);
    expect(col.cells[0].text).toContain('El comprador paga el precio publicado');
    expect(col.counts).toMatchObject({ in: 1, out: 1 });
    const options = (await base()).measures.flatMap((m) => m.options);
    expect(options.find((o) => o.publicationId === flat)!.noOffer).toContain('mientras invita a NAVIDAD');
    expect(options.find((o) => o.publicationId === twelve)!.noOffer).toContain('paga el precio publicado');
    // Recién prendido, todavía no se da por frenado: el canal tarda en mostrarlo.
    expect((await loadProductGrid(db, accountId, productId, now))!.columns.find((c) => c.kind === 'OWN_DISCOUNT' && c.cells.some((x) => x.state === 'ON'))!.cells[0].label).toBe('Adentro');
    // Si la app ya la inscribió en esa campaña y la campaña empezó, el comprador paga el precio de la campaña: no es
    // una forma de cobro sin promoción, y la base figura adentro, debajo del evento.
    const event = await db.promotionSlot.create({ data: { accountId, productId, layer: 'EVENT', kind: 'CAMPAIGN', group: 'DEAL:P-1', name: 'NAVIDAD', start: day(-1), finish: day(9), targetMarginPct: 15 } });
    await db.promotionSlotItem.create({ data: { slotId: event.id, publicationId: flat, state: 'ON', price: 100, appliedAt: now } });
    expect((await column()).cells.map((c) => c.label)).toEqual(['Adentro', 'Adentro']);
    expect((await base()).measures.flatMap((m) => m.options).find((o) => o.publicationId === flat)!.noOffer).toBeUndefined();
    await db.promotionSlot.delete({ where: { id: event.id } });
    // Con el descuento a la vista, no hay aviso.
    await db.channelCopy.updateMany({ data: { discount: 10 } });
    expect((await base()).measures.flatMap((m) => m.options).every((o) => o.noOffer === undefined)).toBe(true);
  });

  it('una relámpago reserva las unidades que pide el canal', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue } = await import('@/lib/promo/apply');
    await db.channelPromotionItem.create({
      data: { publicationId: flat, group: 'LIGHTNING:P-9', ref: JSON.stringify(['LIGHTNING', 'P-9', null]), type: 'LIGHTNING', name: 'Relámpago', kind: 'Oferta relámpago', status: 'invited', join: 'price', start: day(2), finish: day(2.25), maxPrice: listOf(0) - 1, stockMin: 2, stockMax: 5, listPrice: listOf(0), seenAt: now },
    });
    await generatePlan(db, { accountId, productId, now });
    const peak = await db.promotionSlot.findFirstOrThrow({ where: { layer: 'PEAK' }, include: { items: true } });
    expect(peak.items.find((i) => i.publicationId === flat)).toMatchObject({ state: 'PLANNED', stock: 2 });
    expect(peak.items.find((i) => i.publicationId === twelve)).toMatchObject({ state: 'OUT', reason: 'NOT_INVITED' });
    sent.length = 0;
    await applyDue(db, { accountId, itemIds: peak.items.map((i) => i.id), auto: false, userId: null, budgetMs: 60_000, now });
    expect(sent).toEqual([{ what: 'join', publicationId: flat, value: { price: priceForMargin(eco(0, listOf(0)), 15), stock: 2 } }]);
  });

  it('si el canal pide más descuento que su propia ventana, queda afuera sin reintentar; y sin ventana de precios no se manda', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue } = await import('@/lib/promo/apply');
    const LOW = 'Mercado Libre no acepta ese precio en la campaña porque le parece poco descuento. Elegí uno dentro del rango que informa.';
    const lightning = await db.channelPromotionItem.create({
      data: { publicationId: flat, group: 'LIGHTNING:P-9', ref: JSON.stringify(['LIGHTNING', 'P-9', null]), type: 'LIGHTNING', name: 'Relámpago', kind: 'Oferta relámpago', status: 'invited', join: 'price', start: day(2), finish: day(2.25), maxPrice: listOf(0) - 1, stockMin: 2, stockMax: 5, listPrice: listOf(0), seenAt: now },
    });
    await generatePlan(db, { accountId, productId, now });
    const peak = await db.promotionSlot.findFirstOrThrow({ where: { layer: 'PEAK' }, include: { items: true } });
    const item = peak.items.find((i) => i.publicationId === flat)!;
    const asked: (number | null | undefined)[] = [];
    reject = (what, _id, price) => {
      if (what !== 'join') return null;
      asked.push(price);
      return LOW;
    };
    const r = await applyDue(db, { accountId, itemIds: [item.id], auto: true, userId: null, budgetMs: 60_000, now });
    // Un solo pedido, al precio de las reglas: no se baja el precio por su cuenta.
    expect(asked).toEqual([priceForMargin(eco(0, listOf(0)), 15)]);
    expect(r.done).toEqual([]);
    expect(r.skipped[0].why).toContain('pide más descuento del que informa en su ventana de precios');
    expect(await db.promotionSlotItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ state: 'OUT', reason: 'REJECTED', attempts: 0, nextTryAt: null, lastError: null });
    expect(await db.promotionLog.count({ where: { kind: 'ERROR' } })).toBe(0);
    // En las corridas siguientes el producto se vuelve a mirar, y el casillero sigue afuera: no se manda de nuevo.
    asked.length = 0;
    for (let i = 1; i <= 3; i++) await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: new Date(now.getTime() + i * 60_000) });
    expect(asked).toEqual([]);
    expect(await db.promotionSlotItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ state: 'OUT', reason: 'REJECTED' });

    // Si el canal no informa entre qué precios acepta, ni se intenta.
    await db.promotionSlotItem.update({ where: { id: item.id }, data: { state: 'PLANNED', reason: null, reasonText: null } });
    await db.channelPromotionItem.update({ where: { id: lightning.id }, data: { maxPrice: null, minPrice: null } });
    asked.length = 0;
    const blind = await applyDue(db, { accountId, itemIds: [item.id], force: true, auto: true, userId: null, budgetMs: 60_000, now });
    expect(asked).toEqual([]);
    expect(blind.skipped[0].why).toContain('no informa entre qué precios acepta');
    expect(await db.promotionSlotItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ state: 'OUT', reason: 'CHANNEL_ONLY' });
  });

  it('una falla pasajera del canal no cuenta como intento y se reintenta en unos minutos', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue } = await import('@/lib/promo/apply');
    await generatePlan(db, { accountId, productId, now });
    reject = (what, id) => (what === 'discount' && id === flat ? 'Mercado Libre no aceptó el descuento (código 500).' : null);
    const r = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(r).toMatchObject({ due: 2, ahead: 0, transient: 1 });
    expect(r.done.filter((d) => d.ok).map((d) => d.externalId)).toEqual(['MLA2']);
    const item = await db.promotionSlotItem.findFirstOrThrow({ where: { publicationId: flat, state: 'PLANNED', lastError: { not: null } } });
    expect(item).toMatchObject({ attempts: 0, state: 'PLANNED' });
    expect(item.nextTryAt!.getTime() - now.getTime()).toBe(10 * 60_000);
    // Pasados esos minutos, entra.
    reject = null;
    const later = new Date(now.getTime() + 11 * 60_000);
    expect((await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: later })).done.map((d) => [d.externalId, d.ok])).toEqual([['MLA1', true]]);
  });

  it('una relámpago tiene que quedar por debajo de lo que el comprador paga hoy: si eso deja menos que el piso, queda afuera y no se manda', async () => {
    const { decideCampaign } = await import('@/domain/promo/entry');
    const list = listOf(0);
    const inviteOf = { status: 'invited' as const, join: 'price' as const, price: null, minPrice: null, maxPrice: list - 1, channelPct: null, listPrice: list };
    // Sin descuento puesto, va el precio que deja la rentabilidad buscada.
    expect(decideCampaign({ eco: eco(0, list), invite: inviteOf, targetMarginPct: 20, floorMarginPct: 10 })).toMatchObject({ in: true, price: priceForMargin(eco(0, list), 20) });
    // Con un descuento propio que ya deja el piso, mejorarlo queda bajo el piso.
    const today = priceForMargin(eco(0, list), 10)!;
    const out = decideCampaign({ eco: eco(0, list), invite: inviteOf, targetMarginPct: 20, floorMarginPct: 10, below: today });
    expect(out).toMatchObject({ in: false, reason: 'BELOW_FLOOR' });
    expect(out.in ? '' : out.text).toContain('por debajo de lo que el comprador paga hoy');
    // Con un descuento chico, entra por debajo del precio de hoy, al tope.
    const mild = priceForMargin(eco(0, list), 19.5)!;
    expect(decideCampaign({ eco: eco(0, list), invite: inviteOf, targetMarginPct: 20, floorMarginPct: 10, below: mild })).toMatchObject({ in: true, capped: true, price: Math.floor(mild * 0.95) });
  });

  it('pisos por capa: la base por la competencia y NAVIDAD quedan en 10 %, la relámpago puede bajar a 7 % y al terminar sigue NAVIDAD', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue, dueActions } = await import('@/lib/promo/apply');
    const { savePromoSettings } = await import('@/lib/promo/settings');
    // El piso general baja a 7 %. La base y los eventos tienen su piso en 10 %; el pico busca 7 %.
    await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: 20, floorMarginPct: 7, rules: { floors: { basePct: 10, eventPct: 10 }, recipes: { GROWING: { eventMarginPct: 10, peakMarginPct: 7 } } } });
    // Con un tope de descuento amplio, para que los descuentos grandes no esperen confirmación.
    const { saveAccountParams } = await import('@/lib/promo/params');
    await saveAccountParams(db, { accountId, patch: { maxDiscountPct: 45 }, userId: null });
    // En crecimiento y con Pelea por precio: un competidor 40 % más barato que el sin cuotas.
    await db.productPromotion.update({ where: { productId }, data: { competition: 'PRICE_FIGHT', manual: ['lifecycle', 'competition'] } });
    await db.competitorListing.create({ data: { publicationId: flat, title: 'El más barato', listPrice: Math.round(listOf(0) * 0.6), position: 0 } });
    // NAVIDAD ya empezó y el canal acepta cualquier precio: entra a la rentabilidad del evento.
    for (const [id, plan] of [[flat, 0], [twelve, 12]] as const) {
      await db.channelPromotionItem.create({
        data: { publicationId: id, group: 'DEAL:NAV', ref: JSON.stringify(['DEAL', 'NAV', null]), type: 'DEAL', name: 'NAVIDAD', kind: 'Campaña tradicional', status: 'invited', join: 'price', start: day(-1), finish: day(10), maxPrice: listOf(plan) - 1, minPrice: 1000, listPrice: listOf(plan), seenAt: now },
      });
    }
    await generatePlan(db, { accountId, productId, now });
    const slots = await db.promotionSlot.findMany({ where: { productId }, include: { items: true }, orderBy: { start: 'asc' } });
    const base = slots.find((x) => x.layer === 'BASE')!;
    const navidad = slots.find((x) => x.layer === 'EVENT')!;
    // La base baja por la competencia hasta el piso de la base, 10 %, no hasta el general de 7 %.
    expect(Number(base.targetMarginPct)).toBe(10);
    expect(base.name).toContain('al piso de rentabilidad');
    expect(Number(navidad.targetMarginPct)).toBe(10);
    for (const i of [...base.items, ...navidad.items]) expect(Number(i.marginPct)).toBeGreaterThanOrEqual(10);
    // Se prenden la base y NAVIDAD.
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    const joined = await db.promotionSlotItem.findFirstOrThrow({ where: { slotId: navidad.id, publicationId: flat } });
    expect(['ON', 'SCHEDULED']).toContain(joined.state);
    // El canal ya la muestra adentro de NAVIDAD, al precio que se mandó.
    await db.channelPromotionItem.updateMany({ where: { group: 'DEAL:NAV', publicationId: flat }, data: { status: 'active', price: joined.price } });
    await db.channelCopy.update({ where: { publicationId: flat }, data: { discount: 0 } });
    await db.publication.update({ where: { id: flat }, data: { discount: 0 } });

    // Aparece una relámpago durante NAVIDAD. Tiene que mejorar lo que el comprador paga hoy por lo menos un 5 %:
    // desde un evento que deja 10 %, eso deja menos que el piso general de 7 %, así que queda afuera con el motivo.
    const lightning = (over: object = {}) =>
      db.channelPromotionItem.create({
        data: { publicationId: flat, group: 'LIGHTNING:R-1', ref: JSON.stringify(['LIGHTNING', 'R-1', null]), type: 'LIGHTNING', name: 'Relámpago', kind: 'Oferta relámpago', status: 'invited', join: 'price', start: new Date(now.getTime() + 3_600_000), finish: new Date(now.getTime() + 7 * 3_600_000), maxPrice: listOf(0) - 1, minPrice: 1000, stockMin: 1, stockMax: 5, listPrice: listOf(0), seenAt: now, ...over },
      });
    await lightning();
    await generatePlan(db, { accountId, productId, now });
    const peak = await db.promotionSlot.findFirstOrThrow({ where: { productId, layer: 'PEAK' }, include: { items: true } });
    // El pico busca 7 %: puede quedar debajo del piso de la base y del de los eventos.
    expect(Number(peak.targetMarginPct)).toBe(7);
    const tight = peak.items.find((i) => i.publicationId === flat)!;
    expect(tight).toMatchObject({ state: 'OUT', reason: 'BELOW_FLOOR' });
    expect(tight.reasonText).toContain('menos que el piso de 7 %');

    // Con NAVIDAD dejando 14 %, la relámpago sí entra: deja entre 7 % y 10 %, debajo del piso de los eventos.
    const roomy = priceForMargin(eco(0, listOf(0)), 14)!;
    await db.channelPromotionItem.updateMany({ where: { group: 'DEAL:NAV', publicationId: flat }, data: { price: roomy } });
    // Y sin descuento propio prendido en esa forma de cobro: lo que el comprador paga hoy es el precio de NAVIDAD.
    await db.promotionSlotItem.updateMany({ where: { publicationId: flat, slot: { kind: 'OWN_DISCOUNT' } }, data: { state: 'OUT', reason: 'MANUAL', reasonText: 'Sacada a mano.' } });
    await generatePlan(db, { accountId, productId, now });
    const inPeak = await db.promotionSlotItem.findFirstOrThrow({ where: { slotId: peak.id, publicationId: flat } });
    expect([inPeak.state, inPeak.reasonText]).toEqual(['PLANNED', null]);
    expect(Number(inPeak.marginPct)).toBeGreaterThanOrEqual(7);
    expect(Number(inPeak.marginPct)).toBeLessThan(10);
    expect(Number(inPeak.price)).toBeLessThan(roomy);
    // Se anota en la relámpago: NAVIDAD sigue adentro, las dos conviven.
    sent.length = 0;
    await applyDue(db, { accountId, itemIds: [inPeak.id], auto: false, userId: null, budgetMs: 60_000, now });
    expect(sent.map((x) => x.what)).toEqual(['join']);
    expect((await db.promotionSlotItem.findUniqueOrThrow({ where: { id: joined.id } })).state).toBe('ON');

    // Termina la relámpago: no hay nada que apagar ni que volver a prender. La relámpago queda terminada y la forma
    // de cobro sigue en NAVIDAD, que nunca salió.
    const after = new Date(now.getTime() + 8 * 3_600_000);
    await db.channelPromotionItem.deleteMany({ where: { group: 'LIGHTNING:R-1' } });
    sent.length = 0;
    const due = await dueActions(db, { accountId, joinLeadDays: 3, now: after });
    expect(due.filter((d) => d.kind === 'CAMPAIGN')).toEqual([]);
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: after });
    expect(sent.filter((x) => x.what === 'leave')).toEqual([]);
    expect((await db.promotionSlotItem.findUniqueOrThrow({ where: { id: inPeak.id } })).state).toBe('ENDED');
    expect((await db.promotionSlotItem.findUniqueOrThrow({ where: { id: joined.id } })).state).toBe('ON');
  });

  it('reajustar los eventos en curso: en la tradicional bajar es un cambio de precio y subir es salir para volver a entrar; la co-fondeada y la relámpago no se tocan', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue, dueActions } = await import('@/lib/promo/apply');
    const { savePromoSettings } = await import('@/lib/promo/settings');
    const { saveAccountParams } = await import('@/lib/promo/params');
    // Con el techo y el piso en 10 %, el evento entra al 10 %. Sin base, para mirar solo el evento.
    await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: 10, floorMarginPct: 10, rules: { recipes: { GROWING: { base: false } } } });
    await saveAccountParams(db, { accountId, patch: { maxDiscountPct: 45 }, userId: null });
    // NAVIDAD, tradicional, ya empezó: la forma sin cuotas entra al 10 %.
    await db.channelPromotionItem.create({
      data: { publicationId: flat, group: 'DEAL:NAV', ref: JSON.stringify(['DEAL', 'NAV', null]), type: 'DEAL', name: 'NAVIDAD', kind: 'Campaña tradicional', status: 'invited', join: 'price', start: day(-1), finish: day(10), maxPrice: listOf(0) - 1, minPrice: 1000, listPrice: listOf(0), seenAt: now },
    });
    await generatePlan(db, { accountId, productId, now });
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    const navidad = await db.promotionSlot.findFirstOrThrow({ where: { productId, group: 'DEAL:NAV' } });
    const joined = await db.promotionSlotItem.findFirstOrThrow({ where: { slotId: navidad.id, publicationId: flat } });
    const at10 = priceForMargin(eco(0, listOf(0)), 10)!;
    expect(Number(joined.price)).toBe(at10);
    await db.channelPromotionItem.updateMany({ where: { group: 'DEAL:NAV' }, data: { status: 'active', price: joined.price } });
    // La forma en 12 cuotas está adentro de una co-fondeada, y la sin cuotas además en una relámpago que ya corre.
    await db.channelPromotionItem.create({
      data: { publicationId: twelve, group: 'MARKETPLACE_CAMPAIGN:CO', ref: JSON.stringify(['MARKETPLACE_CAMPAIGN', 'CO', 'OFFER-1']), type: 'MARKETPLACE_CAMPAIGN', name: 'CO-FONDEADA', kind: 'Co-fondeada', status: 'active', join: null, start: day(-1), finish: day(10), price: priceForMargin(eco(12, listOf(12)), 10), listPrice: listOf(12), canLeave: true, seenAt: now },
    });
    await db.channelPromotionItem.create({
      data: { publicationId: flat, group: 'LIGHTNING:R-2', ref: JSON.stringify(['LIGHTNING', 'R-2', null]), type: 'LIGHTNING', name: 'Relámpago', kind: 'Oferta relámpago', status: 'active', join: null, start: new Date(now.getTime() - 3_600_000), finish: new Date(now.getTime() + 5 * 3_600_000), price: Math.floor(at10 * 0.94), listPrice: listOf(0), seenAt: now },
    });
    await generatePlan(db, { accountId, productId, now });

    // Sube el piso de los eventos a 11 %. Primero, solo mostrar: cuenta qué cambiaría y no guarda nada.
    await savePromoSettings(db, { accountId, userId: null, rules: { floors: { eventPct: 11 } } });
    sent.length = 0;
    const preview = await generatePlan(db, { accountId, productId, now, preview: true, readjustEvents: true });
    const at11 = priceForMargin(eco(0, listOf(0)), 11)!;
    const change = preview.readjust!.find((r) => r.publicationId === flat)!;
    // Subir: adentro de la campaña el canal solo deja bajar el precio. No es un reajuste: sale para volver a entrar.
    expect(change).toMatchObject({ result: 'leave', type: 'DEAL', before: { price: at10 }, after: { price: at11 }, confirm: false });
    expect(change.why).toContain('solo deja bajarlo');
    expect(change.left).toBeUndefined();
    expect(change.before.marginPct).toBeLessThan(11);
    expect(change.after!.marginPct).toBeGreaterThanOrEqual(11);
    // La co-fondeada no se toca, y dice por qué y que quedó bajo el piso. La relámpago no aparece: los picos no se miran.
    const cofunded = preview.readjust!.find((r) => r.publicationId === twelve)!;
    expect(cofunded).toMatchObject({ result: 'untouched', type: 'MARKETPLACE_CAMPAIGN', after: null });
    expect(cofunded.why).toContain('no deja cambiar el precio');
    expect(cofunded.why).toContain('menos que el piso de 11 %');
    expect(preview.readjust!.some((r) => r.type === 'LIGHTNING')).toBe(false);
    expect((await db.promotionSlotItem.findUniqueOrThrow({ where: { id: joined.id } })).repriceTo).toBeNull();
    expect(await dueActions(db, { accountId, joinLeadDays: 3, now })).toEqual([]);

    // Ahora de verdad: no se anota ningún reajuste. Sale de la campaña sin quedar como decisión a mano.
    const out = await generatePlan(db, { accountId, productId, now, readjustEvents: true });
    expect(out.readjust!.find((r) => r.publicationId === flat)).toMatchObject({ result: 'leave', left: { ok: true } });
    expect(sent).toEqual([{ what: 'leave', publicationId: flat, value: expect.anything() }]);
    expect(await db.promotionSlotItem.findUniqueOrThrow({ where: { id: joined.id } })).toMatchObject({ state: 'OUT', reason: 'REEVALUATE', repriceTo: null });
    expect((await dueActions(db, { accountId, joinLeadDays: 3, now })).filter((d) => d.publicationId === flat)).toEqual([]);
    // Mientras el canal no la invite de nuevo, sigue afuera.
    await generatePlan(db, { accountId, productId, now });
    expect((await db.promotionSlotItem.findUniqueOrThrow({ where: { id: joined.id } })).state).toBe('OUT');
    // El canal la vuelve a invitar: entra sola, al precio de las reglas.
    await db.channelPromotionItem.updateMany({ where: { group: 'DEAL:NAV', publicationId: flat }, data: { status: 'invited', join: 'price', price: null } });
    await generatePlan(db, { accountId, productId, now });
    expect(await db.promotionSlotItem.findUniqueOrThrow({ where: { id: joined.id } })).toMatchObject({ state: 'PLANNED', reason: null });
    sent.length = 0;
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(sent).toEqual([{ what: 'join', publicationId: flat, value: at11 }]);
    await db.channelPromotionItem.updateMany({ where: { group: 'DEAL:NAV', publicationId: flat }, data: { status: 'active', join: null, price: at11 } });
    const back = await db.promotionSlotItem.findUniqueOrThrow({ where: { id: joined.id } });
    expect(back).toMatchObject({ state: 'ON' });
    expect(Number(back.price)).toBe(at11);
    // Ya quedó en regla: otra vez no hay nada que reajustar.
    const again = await generatePlan(db, { accountId, productId, now, readjustEvents: true });
    expect(again.readjust!.find((r) => r.publicationId === flat)!.result).toBe('same');

    // Bajar: el piso de los eventos vuelve a 10 %. Queda anotado y la corrida lo manda como cambio de precio, sin sacarla.
    await savePromoSettings(db, { accountId, userId: null, rules: { floors: { eventPct: 10 } } });
    const down = await generatePlan(db, { accountId, productId, now, readjustEvents: true });
    expect(down.readjust!.find((r) => r.publicationId === flat)).toMatchObject({ result: 'change', before: { price: at11 }, after: { price: at10 } });
    expect(Number((await db.promotionSlotItem.findUniqueOrThrow({ where: { id: joined.id } })).repriceTo)).toBe(at10);
    const due = await dueActions(db, { accountId, joinLeadDays: 3, now });
    expect(due.map((d) => [d.reprice, d.price, d.repriceFrom])).toEqual([[true, at10, at11]]);
    // La vista previa muestra lo que deja al precio nuevo, no lo que dejaba el de antes.
    const { marginAt } = await import('@/domain/promo/entry');
    expect(due[0].marginPct).toBe(Math.round(marginAt(eco(0, listOf(0)), at10)! * 100) / 100);
    expect(due[0].marginPct!).toBeLessThan(Number(back.marginPct));

    // El canal lo rechaza porque allá tiene un precio más bajo que el que conoce la app: sigue adentro, con el motivo.
    reject = (what) => (what === 'reprice' ? 'PRICE_GT_CURRENT - The new offer price is greater than actual offer' : null);
    sent.length = 0;
    const r = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(r.done.map((d) => [d.reprice, d.ok])).toEqual([[true, false]]);
    const kept = await db.promotionSlotItem.findUniqueOrThrow({ where: { id: joined.id } });
    expect(kept).toMatchObject({ state: 'ON', repriceTo: null, lastError: expect.stringContaining('PRICE_GT_CURRENT') });
    expect(Number(kept.price)).toBe(at11);
    reject = null;
    // No se vuelve a anotar el mismo reajuste: la corrida no lo reintenta, y pedirlo de nuevo lo trata como una subida.
    expect(await dueActions(db, { accountId, joinLeadDays: 3, now })).toEqual([]);
    const refused = await generatePlan(db, { accountId, productId, now, preview: true, readjustEvents: true });
    expect(refused.readjust!.find((x) => x.publicationId === flat)!.result).toBe('leave');
    expect((await db.promotionSlotItem.findUniqueOrThrow({ where: { id: joined.id } })).repriceTo).toBeNull();

    // Sin ese rechazo, la bajada se manda como cambio de precio.
    await db.promotionSlotItem.update({ where: { id: joined.id }, data: { lastError: null } });
    await generatePlan(db, { accountId, productId, now, readjustEvents: true });
    sent.length = 0;
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(sent).toEqual([{ what: 'reprice', publicationId: flat, value: at10 }]);
    const after = await db.promotionSlotItem.findUniqueOrThrow({ where: { id: joined.id } });
    expect(after).toMatchObject({ state: 'ON', repriceTo: null });
    expect(Number(after.price)).toBe(at10);

    // Un reajuste anotado que subiría el precio no se manda: el canal lo rechaza siempre.
    await db.promotionSlotItem.update({ where: { id: joined.id }, data: { repriceTo: at11 } });
    sent.length = 0;
    const up = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(sent).toEqual([]);
    expect(up.skipped.map((x) => x.why).join(' ')).toContain('solo deja bajarlo');
    expect(await db.promotionSlotItem.findUniqueOrThrow({ where: { id: joined.id } })).toMatchObject({ state: 'ON', repriceTo: null, lastError: expect.stringContaining('PRICE_GT_CURRENT') });
  }, 60_000);

  it('un reajuste que deja más de 20 % de descuento en un producto sin tope espera confirmación', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue, confirmBigDiscounts, dueActions, pendingConfirmations } = await import('@/lib/promo/apply');
    const { savePromoSettings } = await import('@/lib/promo/settings');
    await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: 12, floorMarginPct: 10 });
    // Ya está adentro de NAVIDAD con un precio que deja 30 %; la receta busca 12 %, y eso es más de 20 % de descuento.
    const high = priceForMargin(eco(0, listOf(0)), 30)!;
    await db.channelPromotionItem.create({
      data: { publicationId: flat, group: 'DEAL:NAV', ref: JSON.stringify(['DEAL', 'NAV', null]), type: 'DEAL', name: 'NAVIDAD', kind: 'Campaña tradicional', status: 'active', join: null, start: day(-1), finish: day(10), price: high, maxPrice: listOf(0) - 1, minPrice: 1000, listPrice: listOf(0), canLeave: true, seenAt: now },
    });
    await db.productPromotion.update({ where: { productId }, data: { lifecycle: 'MATURE' } });
    await generatePlan(db, { accountId, productId, now, readjustEvents: true });
    const waiting = await pendingConfirmations(db, { accountId, now });
    expect(waiting).toHaveLength(1);
    expect(waiting[0].price).toBe(priceForMargin(eco(0, listOf(0)), 12));
    expect(waiting[0].discountPct!).toBeGreaterThan(20);
    // Sin confirmar no toca nada; ni la corrida que vuelve a mirar el producto le saca la espera.
    expect(await dueActions(db, { accountId, joinLeadDays: 3, now })).toEqual([]);
    await generatePlan(db, { accountId, productId, now });
    expect(await pendingConfirmations(db, { accountId, now })).toHaveLength(1);
    // Confirmado, queda para mandar.
    expect(await confirmBigDiscounts(db, { accountId, itemIds: [waiting[0].itemId], now })).toBe(1);
    expect((await dueActions(db, { accountId, joinLeadDays: 3, now })).map((d) => d.reprice)).toEqual([true]);
    sent.length = 0;
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(sent.map((x) => x.what)).toEqual(['reprice']);
  }, 30_000);

  it('reajuste en una tradicional sin rango informado: si sube y deja 5 % de descuento o más sale para volver a entrar; nunca baja a ciegas', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue, dueActions } = await import('@/lib/promo/apply');
    const { savePromoSettings } = await import('@/lib/promo/settings');
    const { discountOf } = await import('@/domain/promo/params');
    const list = listOf(0);
    const { marginAt } = await import('@/domain/promo/entry');
    const marginFor = (discountPct: number) => marginAt(eco(0, list), Math.round(list * (1 - discountPct / 100)));
    // Ya adentro de NAVIDAD, sin que el canal informe el rango ni haya quedado el de la invitación.
    const inside = async (price: number) => {
      await db.promotionSlotItem.deleteMany({});
      await db.promotionSlot.deleteMany({});
      await db.channelPromotionItem.deleteMany({});
      await db.channelPromotionItem.create({
        data: { publicationId: flat, group: 'DEAL:NAV', ref: JSON.stringify(['DEAL', 'NAV', null]), type: 'DEAL', name: 'NAVIDAD', kind: 'Campaña tradicional', status: 'active', join: null, start: day(-1), finish: day(10), price, listPrice: list, canLeave: true, seenAt: now },
      });
      await generatePlan(db, { accountId, productId, now });
    };
    await db.productPromotion.update({ where: { productId }, data: { lifecycle: 'MATURE' } });
    const item = () => db.promotionSlotItem.findFirstOrThrow({ where: { publicationId: flat, slot: { group: 'DEAL:NAV' } } });

    // Sube el precio y queda con 13 % de descuento: adentro de la campaña no se puede subir, sale para volver a entrar.
    const target13 = marginFor(13)!;
    await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: Math.round(target13 * 100) / 100, floorMarginPct: 5 });
    await inside(Math.round(list * 0.8));
    const up = await generatePlan(db, { accountId, productId, now, preview: true, readjustEvents: true });
    expect(up.readjust).toHaveLength(1);
    expect(up.readjust![0]).toMatchObject({ result: 'leave', range: 'sin rango', before: { price: Math.round(list * 0.8) } });
    expect(up.readjust![0].after!.price).toBeGreaterThan(Math.round(list * 0.8));
    expect(Math.round(discountOf(list, up.readjust![0].after!.price)!)).toBe(13);
    expect((await item()).state).toBe('ON');
    sent.length = 0;
    await generatePlan(db, { accountId, productId, now, readjustEvents: true });
    expect(sent).toEqual([{ what: 'leave', publicationId: flat, value: expect.anything() }]);
    expect(await item()).toMatchObject({ state: 'OUT', reason: 'REEVALUATE', repriceTo: null });
    // No queda ningún cambio de precio para mandar.
    sent.length = 0;
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(sent.filter((x) => x.what === 'reprice')).toEqual([]);

    // Si el canal no deja sacarla, sigue adentro al precio anterior, con el motivo.
    await inside(Math.round(list * 0.8));
    reject = (what) => (what === 'leave' ? 'El canal no deja salir de la campaña' : null);
    const stuck = await generatePlan(db, { accountId, productId, now, readjustEvents: true });
    expect(stuck.readjust![0]).toMatchObject({ result: 'leave', left: { ok: false, message: expect.stringContaining('no deja salir') } });
    expect(await item()).toMatchObject({ state: 'ON', repriceTo: null });
    expect(Number((await item()).price)).toBe(Math.round(list * 0.8));
    expect(await dueActions(db, { accountId, joinLeadDays: 3, now })).toEqual([]);
    reject = null;

    // Sube el precio pero quedaría con 4 % de descuento: no se manda.
    const target4 = marginFor(4)!;
    await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: Math.round(target4 * 100) / 100, floorMarginPct: 5 });
    await inside(Math.round(list * 0.8));
    const tiny = await generatePlan(db, { accountId, productId, now, readjustEvents: true });
    expect(tiny.readjust![0]).toMatchObject({ result: 'untouched', range: 'sin rango', after: null });
    expect(tiny.readjust![0].why).toContain('menos del 5 %');
    expect((await item()).repriceTo).toBeNull();

    // Bajaría el precio sin conocer el rango: no se manda.
    await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: Math.round(target13 * 100) / 100, floorMarginPct: 5 });
    await inside(Math.round(list * 0.92));
    const down = await generatePlan(db, { accountId, productId, now, readjustEvents: true });
    expect(down.readjust![0]).toMatchObject({ result: 'untouched', range: 'sin rango', after: null });
    expect(down.readjust![0].why).toContain('sin conocer el rango no se baja');
    expect(await dueActions(db, { accountId, joinLeadDays: 3, now })).toEqual([]);

    // Con el rango que informó la invitación de esa publicación, sí se puede bajar.
    await db.promotionSlotItem.update({ where: { id: (await item()).id }, data: { inviteMinPrice: 1000, inviteMaxPrice: list - 1 } });
    const known = await generatePlan(db, { accountId, productId, now, preview: true, readjustEvents: true });
    expect(known.readjust![0]).toMatchObject({ result: 'change', range: 'invitación' });
    expect(known.readjust![0].after!.price).toBeLessThan(Math.round(list * 0.92));
    // Y si la que lo tiene es otra publicación del producto en la misma campaña, se toma en proporción a su precio.
    await db.promotionSlotItem.update({ where: { id: (await item()).id }, data: { inviteMinPrice: null, inviteMaxPrice: null } });
    await db.channelPromotionItem.create({
      data: { publicationId: twelve, group: 'DEAL:NAV', ref: JSON.stringify(['DEAL', 'NAV', null]), type: 'DEAL', name: 'NAVIDAD', kind: 'Campaña tradicional', status: 'invited', join: 'price', start: day(-1), finish: day(10), minPrice: 1000, maxPrice: listOf(12) - 1, listPrice: listOf(12), seenAt: now },
    });
    await generatePlan(db, { accountId, productId, now });
    const family = await generatePlan(db, { accountId, productId, now, preview: true, readjustEvents: true });
    expect(family.readjust!.find((r) => r.publicationId === flat)).toMatchObject({ result: 'change', range: 'familia' });
  }, 90_000);

  it('la corrida automática no reajusta por su cuenta los eventos en curso', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue, dueActions } = await import('@/lib/promo/apply');
    const { promotionsPass } = await import('@/lib/promo/run');
    const { savePromoSettings } = await import('@/lib/promo/settings');
    const list = listOf(0);
    await db.productPromotion.update({ where: { productId }, data: { lifecycle: 'MATURE' } });
    await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: 30, floorMarginPct: 5 });
    await db.channelPromotionItem.create({
      data: { publicationId: flat, group: 'DEAL:NAV', ref: JSON.stringify(['DEAL', 'NAV', null]), type: 'DEAL', name: 'NAVIDAD', kind: 'Campaña tradicional', status: 'active', join: null, start: day(-1), finish: day(10), price: Math.round(list * 0.8), minPrice: 1000, maxPrice: list - 1, listPrice: list, canLeave: true, seenAt: now },
    });
    // Rearmar sin pedir el reajuste, lo que toca y la pasada automática: ninguno le cambia el precio al evento en curso.
    await generatePlan(db, { accountId, productId, now });
    sent.length = 0;
    await applyDue(db, { accountId, auto: false, userId: null, budgetMs: 60_000, now });
    await promotionsPass(db, { budgetMs: 20_000, now });
    expect(sent.filter((x) => x.what === 'reprice')).toEqual([]);
    const item = await db.promotionSlotItem.findFirstOrThrow({ where: { publicationId: flat, slot: { group: 'DEAL:NAV' } } });
    expect(item.repriceTo).toBeNull();
    expect(Number(item.price)).toBe(Math.round(list * 0.8));
    expect((await dueActions(db, { accountId, joinLeadDays: 3, now })).filter((d) => d.reprice)).toEqual([]);
    // Pidiéndolo, sí.
    const asked = await generatePlan(db, { accountId, productId, now, readjustEvents: true });
    expect(asked.readjust![0].result).toBe('leave');
    expect((await dueActions(db, { accountId, joinLeadDays: 3, now })).filter((d) => d.reprice)).toEqual([]);
    expect(await db.promotionSlotItem.findUniqueOrThrow({ where: { id: item.id } })).toMatchObject({ state: 'OUT', reason: 'REEVALUATE' });
  }, 60_000);

  it('cada corrida automática queda anotada, haya hecho algo o no, y mientras una está en curso no arranca otra', async () => {
    const { promotionsPass, lastRuns } = await import('@/lib/promo/run');
    await db.promotionSettings.create({ data: { accountId, sweptAt: now, classifiedAt: now, paused: true, healthyMarginPct: 25 } });
    await promotionsPass(db, { budgetMs: 60_000, trigger: 'prueba', now });
    await db.promotionSettings.update({ where: { accountId }, data: { paused: false } });
    await promotionsPass(db, { budgetMs: 60_000, now });
    await promotionsPass(db, { budgetMs: 60_000, now });
    const runs = await lastRuns(db, accountId);
    expect(runs.map((r) => [r.trigger, r.paused, r.due, r.applied, r.finishedAt !== null]).reverse()).toEqual([
      ['prueba', true, 0, 0, true],
      ['programada', false, 2, 2, true],
      ['programada', false, 0, 0, true],
    ]);
    expect(runs[2].note).toContain('freno de emergencia');
    expect(runs[0].note).toContain('No había nada');
    // Una corrida sin cerrar hace de candado.
    await db.promotionRun.create({ data: { accountId, trigger: 'otra' } });
    expect(await promotionsPass(db, { budgetMs: 60_000, now })).toMatchObject({ busy: true, accounts: 0, pending: false });
    expect(await db.promotionRun.count()).toBe(4);
  });

  it('con poco tiempo manda lo que entra, dice cuánto queda y la vuelta siguiente lo termina sin repetir', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue } = await import('@/lib/promo/apply');
    await generatePlan(db, { accountId, productId, now });
    const first = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: -1, now });
    expect(first).toMatchObject({ due: 2, pending: 2 });
    expect(first.done).toEqual([]);
    const second = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(second.done.filter((d) => d.ok)).toHaveLength(2);
    expect(second.pending).toBe(0);
    expect(sent.map((x) => x.what)).toEqual(['discount', 'discount']);
  });

  it('la pasada de cada hora: arma el almanaque que falta y, salvo con el freno de emergencia puesto, manda lo que toca', async () => {
    const { promotionsPass } = await import('@/lib/promo/run');
    const { classifyAccount } = await import('@/lib/promo/classify');
    // Una cuenta que no usa Promociones no se toca.
    expect(await promotionsPass(db, { budgetMs: 60_000, now })).toMatchObject({ accounts: 0, planned: 0, applied: 0 });
    // Con las invitaciones y la clasificación al día, y el freno de emergencia puesto: arma el almanaque y no manda nada.
    await db.promotionSettings.create({ data: { accountId, sweptAt: now, classifiedAt: now, paused: true, healthyMarginPct: 25 } });
    const off = await promotionsPass(db, { budgetMs: 60_000, now });
    expect(off).toMatchObject({ accounts: 1, planned: 1, applied: 0, pending: false });
    expect(sent).toEqual([]);
    expect(await db.promotionSlotItem.count({ where: { state: 'PLANNED' } })).toBeGreaterThan(0);
    // Con el freno suelto: manda la base que empieza hoy, una vez.
    await db.promotionSettings.update({ where: { accountId }, data: { paused: false } });
    const on = await promotionsPass(db, { budgetMs: 60_000, now });
    expect(on).toMatchObject({ planned: 0, applied: 2, failed: 0 });
    expect(sent.map((x) => x.what)).toEqual(['discount', 'discount']);
    expect((await promotionsPass(db, { budgetMs: 60_000, now })).applied).toBe(0);
    expect(await db.promotionLog.count({ where: { auto: true, kind: 'ON' } })).toBe(2);

    // La regla: recién publicado es nuevo a posicionar, pero lo puesto a mano no se pisa.
    const kept = await classifyAccount(db, { accountId, apply: true, now });
    expect(kept.changed).toEqual([]);
    expect(kept.products[0].lifecycle).toMatchObject({ now: 'GROWING', proposed: 'NEW', manual: true, changes: false });
    await db.productPromotion.update({ where: { productId }, data: { manual: [] } });
    const changed = await classifyAccount(db, { accountId, apply: true, now });
    expect(changed.changed).toEqual([productId]);
    expect(await db.productPromotion.findUniqueOrThrow({ where: { productId } })).toMatchObject({ lifecycle: 'NEW', why: { lifecycle: expect.stringContaining('menos de 60') } });
    // Con un competidor más barato que el sin cuotas, cargado en el producto o en una publicación: pelea por precio.
    await db.competitorListing.create({ data: { publicationId: twelve, title: 'Otro vendedor', listPrice: listOf(0) + 50_000, position: 0 } });
    expect((await classifyAccount(db, { accountId, apply: false, now })).products[0].competition).toMatchObject({ proposed: null, changes: false });
    await db.competitorListing.create({ data: { productId, title: 'El más barato', listPrice: listOf(0), discountPct: 10, position: 1 } });
    const fight = await classifyAccount(db, { accountId, apply: true, now });
    expect(fight.products[0].facts.competitorPrice).toBe(Math.round(listOf(0) * 0.9));
    expect(await db.productPromotion.findUniqueOrThrow({ where: { productId } })).toMatchObject({ competition: 'PRICE_FIGHT' });
  });

  it('con una lista de marcas que cuentan para la marca del producto, la competencia mira solo esas; y una etiqueta sacada a mano no vuelve', async () => {
    const { classifyAccount } = await import('@/lib/promo/classify');
    const { savePromoSettings } = await import('@/lib/promo/settings');
    const { loadProductPromo } = await import('@/lib/promo/product');
    const { setPromoTags } = await import('@/lib/promo/tags');
    await db.product.update({ where: { id: productId }, data: { brand: 'RIK' } });
    await db.productPromotion.update({ where: { productId }, data: { manual: [] } });
    // Un competidor de segunda, mucho más barato, y uno de primera, mucho más caro.
    await db.competitorListing.create({ data: { productId, title: 'Barato', brand: 'Akuro', listPrice: Math.round(listOf(0) * 0.5), position: 0 } });
    await db.competitorListing.create({ data: { productId, title: 'De primera', brand: 'mahle', listPrice: Math.round(listOf(0) * 1.6), position: 1 } });
    // Sin lista, pelea por precio contra el más barato de cualquier marca.
    expect((await classifyAccount(db, { accountId, apply: false, now })).products[0].competition).toMatchObject({ proposed: 'PRICE_FIGHT' });
    // Con la lista para RIK, solo cuenta el de primera, que está muy arriba: no pelea por precio.
    await savePromoSettings(db, { accountId, userId: null, rules: { classify: { competitorBrands: { rik: ['Mahle', 'Perfect Circle'] } } } });
    const far = (await classifyAccount(db, { accountId, apply: false, now })).products[0];
    expect(far.competition).toMatchObject({ proposed: null });
    expect(far.competition!.why).toContain('de las marcas que cuentan (Mahle, Perfect Circle)');
    // El precio a igualar de "Pelea por precio" sale de la misma lista: el de primera, no el más barato.
    await db.competitorListing.create({ data: { publicationId: flat, title: 'Barato', brand: 'Akuro', listPrice: 1000, position: 0 } });
    await db.competitorListing.create({ data: { publicationId: flat, title: 'De primera', brand: 'Perfect Circle', listPrice: 9000, position: 1 } });
    expect((await loadProductPromo(db, accountId, productId))!.competitor?.price).toBe(9000);
    await db.competitorListing.deleteMany({ where: { publicationId: flat } });
    // Si el de primera está cerca, sí pelea.
    await db.competitorListing.updateMany({ where: { title: 'De primera' }, data: { listPrice: listOf(0) } });
    expect((await classifyAccount(db, { accountId, apply: false, now })).products[0].competition).toMatchObject({ proposed: 'PRICE_FIGHT' });
    // Sin ninguno de esas marcas en su tabla: sin competencia.
    await db.competitorListing.deleteMany({ where: { title: 'De primera' } });
    const none = (await classifyAccount(db, { accountId, apply: true, now })).products[0];
    expect(none.competition).toMatchObject({ proposed: 'NO_COMPETITION' });
    expect(await db.productPromotion.findUniqueOrThrow({ where: { productId } })).toMatchObject({ competition: 'NO_COMPETITION' });
    // Otra marca de producto sigue mirando a todos.
    await db.product.update({ where: { id: productId }, data: { brand: 'Persan' } });
    expect((await classifyAccount(db, { accountId, apply: false, now })).products[0].competition).toMatchObject({ proposed: 'PRICE_FIGHT' });

    // Sacar la etiqueta a mano la deja marcada como manual: la regla no la vuelve a poner.
    await setPromoTags(db, { accountId, productIds: [productId], change: { competition: null }, userId: null });
    expect(await db.productPromotion.findUniqueOrThrow({ where: { productId } })).toMatchObject({ competition: null, manual: expect.arrayContaining(['competition']) });
    const again = await classifyAccount(db, { accountId, apply: true, now });
    expect(again.products[0].competition).toMatchObject({ manual: true, changes: false });
    expect((await db.productPromotion.findUniqueOrThrow({ where: { productId } })).competition).toBeNull();
  });

  it('un producto nace en Manual con lo que ya tiene inscripto; pasa a Automático preguntando por lo que las reglas no incluirían, y vuelve a Manual con sus franjas', async () => {
    const { adoptExisting, clearManualPlan, modeConflicts, setMode } = await import('@/lib/promo/mode');
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue } = await import('@/lib/promo/apply');
    const { loadProductGrid } = await import('@/lib/promo/view');
    const { hasNoEnd } = await import('@/domain/promo/plan');
    // Sin haber tocado nada, está en Manual. En el canal ya tiene un descuento propio en sin cuotas y está adentro de una campaña en 12 cuotas.
    await db.productPromotion.deleteMany();
    await db.publication.update({ where: { id: flat }, data: { discount: 10 } });
    await db.channelCopy.update({ where: { publicationId: flat }, data: { discount: 10 } });
    await invite(twelve, 12, { status: 'active', join: null, canLeave: true, price: priceForMargin(eco(12, listOf(12)), 12), start: day(-2), finish: day(20) });
    expect((await loadProductGrid(db, accountId, productId, now))!.mode).toBe('MANUAL');
    // En Manual las reglas no arman nada.
    expect(await generatePlan(db, { accountId, productId, now })).toMatchObject({ skipped: expect.stringContaining('Está en Manual'), created: 0 });
    expect(await db.promotionSlot.count()).toBe(0);

    // Nace con lo que el canal ya muestra: el descuento propio como franja sin fin y la campaña, cada una solo con su publicación.
    expect(await adoptExisting(db, { accountId, productId, now })).toEqual({ adopted: 2 });
    expect(await adoptExisting(db, { accountId, productId, now })).toEqual({ adopted: 0 });
    const born = await db.promotionSlot.findMany({ orderBy: { kind: 'asc' }, include: { items: true } });
    expect(born.map((s) => [s.kind, s.source, s.items.map((i) => [i.publicationId, i.state, i.fixed])])).toEqual([
      ['CAMPAIGN', 'MANUAL', [[twelve, 'ON', true]]],
      ['OWN_DISCOUNT', 'MANUAL', [[flat, 'ON', true]]],
    ]);
    const own = born.find((s) => s.kind === 'OWN_DISCOUNT')!;
    const campaign = born.find((s) => s.kind === 'CAMPAIGN')!;
    expect(hasNoEnd(own.finish)).toBe(true);
    expect(Number(own.items[0].discountPct)).toBe(10);
    // Nada de esto tocó el canal, y no hay nada para ejecutar.
    expect(sent).toEqual([]);
    expect((await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now })).done).toEqual([]);

    // Antes de pasar a Automático: recién publicado, la regla lo pone como nuevo, que lleva base y no eventos sin ventas.
    // El descuento propio sigue con la base; de la campaña hay que decidir.
    const conflicts = await modeConflicts(db, { accountId, productId, now });
    expect(conflicts.map((c) => [c.slotId, c.name, c.publications.map((p) => p.externalId)])).toEqual([[campaign.id, 'HOT SALE', ['MLA2']]]);
    // Se pasa sacando la campaña del canal.
    const toAuto = await setMode(db, { accountId, productId, mode: 'AUTO', takeOut: [campaign.id], userId: null, now });
    expect(toAuto).toMatchObject({ mode: 'AUTO', kept: 1 });
    expect(toAuto.takenOut.map((t) => [t.externalId, t.ok])).toEqual([['MLA2', true]]);
    expect(sent).toEqual([{ what: 'leave', publicationId: twelve, value: priceForMargin(eco(12, listOf(12)), 12) }]);
    expect(await db.productPromotion.findUniqueOrThrow({ where: { productId } })).toMatchObject({ mode: 'AUTO', lifecycle: 'NEW' });
    // Las reglas armaron su base, aunque siga la franja sin fin.
    const base = await db.promotionSlot.findMany({ where: { source: 'PLAN', layer: 'BASE' }, orderBy: { start: 'asc' } });
    expect(base.length).toBeGreaterThan(2);
    // Al prenderse la base, reemplaza al descuento que tenía: la franja sin fin queda terminada.
    sent.length = 0;
    const applied = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(applied.done.map((d) => [d.externalId, d.action, d.ok])).toEqual([
      ['MLA1', 'ON', true],
      ['MLA2', 'ON', true],
    ]);
    expect(await db.promotionSlotItem.findFirstOrThrow({ where: { slotId: own.id } })).toMatchObject({ state: 'ENDED' });

    // De vuelta a Manual: las franjas de las reglas quedan para editarlas, con sus precios.
    const toManual = await setMode(db, { accountId, productId, mode: 'MANUAL', userId: null, now });
    expect(toManual).toMatchObject({ mode: 'MANUAL', removed: 0, kept: base.length });
    expect(await db.promotionSlot.count({ where: { source: 'PLAN' } })).toBe(0);
    expect(await db.promotionSlotItem.count({ where: { slotId: base[1].id, fixed: true } })).toBe(2);
    // En Manual, lo que estaba por entrar sigue en el plan y la app lo ejecuta en su fecha.
    sent.length = 0;
    const later = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: day(14) });
    expect(later.done.every((d) => d.ok && d.action === 'ON')).toBe(true);
    expect(sent.map((x) => x.what)).toEqual(['discount', 'discount']);
    // Borrar lo planeado saca solo lo que no empezó.
    const removed = await clearManualPlan(db, { accountId, productId, now: day(14) });
    expect(removed).toBe(base.length - 2);
    expect(await db.promotionSlot.count({ where: { layer: 'BASE', finish: { gt: day(14) }, id: { not: own.id } } })).toBe(1);
    // En Automático no se borra a mano.
    await setMode(db, { accountId, productId, mode: 'AUTO', userId: null, now: day(14) });
    await expect(clearManualPlan(db, { accountId, productId, now: day(14) })).rejects.toThrow('primero pasalo a Manual');
  });

  it('al pasar a Automático, una campaña que las reglas también llevan pasa a ser de ellas: lo que ya está adentro sigue y deciden las demás publicaciones', async () => {
    const { adoptExisting, modeConflicts, setMode } = await import('@/lib/promo/mode');
    // En Manual, con el ciclo de vida puesto a mano en madurada, que lleva eventos. La de 12 cuotas ya está adentro; la sin cuotas está invitada.
    await db.productPromotion.update({ where: { productId }, data: { mode: 'MANUAL', lifecycle: 'MATURE', manual: ['lifecycle'] } });
    await invite(flat, 0);
    await invite(twelve, 12, { status: 'active', join: null, canLeave: true, price: priceForMargin(eco(12, listOf(12)), 12) });
    await adoptExisting(db, { accountId, productId, now });
    const slot = await db.promotionSlot.findFirstOrThrow({ include: { items: true } });
    expect(slot).toMatchObject({ source: 'MANUAL', group: 'DEAL:P-1' });
    expect(slot.items.map((i) => i.publicationId)).toEqual([twelve]);
    // Las reglas también llevan esa campaña: no hay nada que preguntar.
    expect(await modeConflicts(db, { accountId, productId, now })).toEqual([]);
    const r = await setMode(db, { accountId, productId, mode: 'AUTO', userId: null, now });
    expect(r).toMatchObject({ kept: 1, removed: 0, takenOut: [] });
    const after = await db.promotionSlot.findUniqueOrThrow({ where: { id: slot.id }, include: { items: true } });
    expect(after.source).toBe('PLAN');
    expect(new Map(after.items.map((i) => [i.publicationId, i.state]))).toEqual(new Map([[twelve, 'ON'], [flat, 'PLANNED']]));
    expect(await db.promotionSlot.count({ where: { group: 'DEAL:P-1' } })).toBe(1);
    expect(sent).toEqual([]);
  });

  it('en Manual se arma el almanaque a mano: descuento propio con fechas, una campaña del canal, lo que se pisa y una reserva', async () => {
    const { enrollManual, quoteEnroll, repriceManual } = await import('@/lib/promo/enroll');
    const { applyDue, dueActions } = await import('@/lib/promo/apply');
    const { adoptExisting } = await import('@/lib/promo/mode');
    const { hasNoEnd } = await import('@/domain/promo/plan');
    const both = (by: 'MARGIN' | 'PRICE' | 'PCT', value: number) => [flat, twelve].map((publicationId) => ({ publicationId, by, value }));
    // En Automático no se arma a mano.
    await expect(enrollManual(db, { accountId, input: { productId, kind: 'OWN_DISCOUNT', rows: both('MARGIN', 20) }, now })).rejects.toThrow('primero pasalo a Manual');
    await db.productPromotion.update({ where: { productId }, data: { mode: 'MANUAL' } });

    // Lo que quedaría, sin guardar: cada una con su precio, con el costo de sus cuotas. Debajo del piso avisa y deja seguir.
    const low = await quoteEnroll(db, { accountId, input: { productId, kind: 'OWN_DISCOUNT', rows: both('MARGIN', 6) }, now });
    expect(low.rows.map((r) => [r.problem, r.warning?.includes('menos que el piso de 10 %')])).toEqual([[null, true], [null, true]]);
    // Lo que el canal no va a aceptar no entra: un descuento propio de menos de 5 %.
    const tiny = await quoteEnroll(db, { accountId, input: { productId, kind: 'OWN_DISCOUNT', rows: both('PCT', 3) }, now });
    expect(tiny.rows.every((r) => r.problem?.includes('más de 5 %'))).toBe(true);
    await expect(enrollManual(db, { accountId, input: { productId, kind: 'OWN_DISCOUNT', rows: both('PCT', 3) }, now })).rejects.toThrow('No se pudo inscribir ninguna');
    expect(await db.promotionSlot.count()).toBe(0);

    // Descuento propio desde hoy, sin fin, buscando 20 % en cada una.
    const own = await enrollManual(db, { accountId, input: { productId, kind: 'OWN_DISCOUNT', rows: both('MARGIN', 20) }, now });
    if (!own.saved) throw new Error('no guardó');
    expect(own).toMatchObject({ enrolled: 2, skipped: [], cut: 0 });
    const ownSlot = await db.promotionSlot.findUniqueOrThrow({ where: { id: own.slotId }, include: { items: true } });
    expect(ownSlot).toMatchObject({ source: 'MANUAL', kind: 'OWN_DISCOUNT', layer: 'BASE' });
    expect(hasNoEnd(ownSlot.finish)).toBe(true);
    for (const i of ownSlot.items) {
      expect(i).toMatchObject({ state: 'PLANNED', fixed: true, priceBy: 'MARGIN' });
      expect(Number(i.marginPct)).toBeGreaterThanOrEqual(20);
      expect(Number(i.discountPct)).toBeGreaterThanOrEqual(5);
    }
    // Nada se mandó al guardar. La app lo ejecuta en su fecha.
    expect(sent).toEqual([]);
    const first = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    expect(first.done.map((d) => [d.externalId, d.action, d.ok])).toEqual([
      ['MLA1', 'ON', true],
      ['MLA2', 'ON', true],
    ]);
    expect(sent.map((x) => x.what)).toEqual(['discount', 'discount']);
    // Las reglas no la vuelven a decidir: sigue con el precio que se cargó, aunque cambie el costo.
    await db.product.update({ where: { id: productId }, data: { replacementCost: COST * 1.3 } });
    await adoptExisting(db, { accountId, productId, now });
    expect((await db.promotionSlotItem.findMany({ where: { slotId: own.slotId } })).every((i) => i.state === 'ON')).toBe(true);
    await db.product.update({ where: { id: productId }, data: { replacementCost: COST } });

    // Una campaña del canal, del día 10 al 17. Fuera de lo que acepta el canal, no entra.
    await invite(flat, 0);
    await invite(twelve, 12);
    const tooHigh = await quoteEnroll(db, { accountId, input: { productId, kind: 'CAMPAIGN', group: 'DEAL:P-1', rows: [{ publicationId: flat, by: 'PRICE', value: listOf(0) - 10 }] }, now });
    expect(tooHigh.rows[0].problem).toContain('o menos en esta campaña');
    // Se pisa con el descuento propio: sin decir qué hacer, no guarda y dice con qué.
    const asked = await enrollManual(db, { accountId, input: { productId, kind: 'CAMPAIGN', group: 'DEAL:P-1', rows: both('MARGIN', 15) }, now });
    expect(asked.saved).toBe(false);
    expect(asked.quote.overlaps.map((o) => [o.externalId, o.name, o.canCut])).toEqual([
      ['MLA1', 'Descuento propio', true],
      ['MLA2', 'Descuento propio', true],
    ]);
    expect(await db.promotionSlot.count()).toBe(1);
    // Cortando la anterior: el descuento propio termina cuando empieza la campaña.
    const cut = await enrollManual(db, { accountId, input: { productId, kind: 'CAMPAIGN', group: 'DEAL:P-1', rows: both('MARGIN', 15), overlap: 'cut' }, now });
    if (!cut.saved) throw new Error('no guardó');
    expect(cut).toMatchObject({ enrolled: 2, cut: 2 });
    expect((await db.promotionSlot.findUniqueOrThrow({ where: { id: own.slotId } })).finish).toEqual(day(10));
    const campaign = await db.promotionSlot.findUniqueOrThrow({ where: { id: cut.slotId }, include: { items: true } });
    expect(campaign).toMatchObject({ kind: 'CAMPAIGN', layer: 'EVENT', group: 'DEAL:P-1', name: 'HOT SALE', start: day(10), finish: day(17) });
    expect(Number(campaign.items.find((i) => i.publicationId === flat)!.price)).toBe(priceForMargin(eco(0, listOf(0)), 15));
    // Antes de que entre se le puede cambiar el precio a una; ya adentro, no.
    const item = campaign.items.find((i) => i.publicationId === twelve)!;
    const repriced = await repriceManual(db, { accountId, itemId: item.id, by: 'MARGIN', value: 16 });
    expect(repriced.marginPct).toBeGreaterThanOrEqual(16);
    const on = await db.promotionSlotItem.findFirstOrThrow({ where: { slotId: own.slotId } });
    await expect(repriceManual(db, { accountId, itemId: on.id, by: 'PCT', value: 12 })).rejects.toThrow('Ya está en el canal');

    // Una reserva para un evento que todavía no tiene invitación: no hay nada para mandar hasta que llegue.
    const event = await db.promotionEvent.create({ data: { accountId, name: 'Cyber Monday', tier: 'T1', start: day(40), finish: day(47), match: 'cyber' } });
    const reserve = await enrollManual(db, { accountId, input: { productId, kind: 'RESERVE', eventId: event.id, rows: both('MARGIN', 14) }, now });
    if (!reserve.saved) throw new Error('no guardó');
    const waiting = await db.promotionSlot.findUniqueOrThrow({ where: { id: reserve.slotId }, include: { items: true } });
    expect(waiting).toMatchObject({ kind: 'CAMPAIGN', group: null, eventId: event.id, name: 'Cyber Monday', start: day(40) });
    expect(waiting.items.every((i) => i.state === 'PLANNED' && i.price === null && Number(i.priceValue) === 14)).toBe(true);
    expect((await dueActions(db, { accountId, joinLeadDays: 3, now: day(39) })).filter((d) => d.slotId === reserve.slotId)).toEqual([]);
    // Llega la invitación del canal, solo para la sin cuotas: la reserva pasa a ser de esa campaña, con el precio que se había cargado.
    const cyberList = listOf(0);
    await db.channelPromotionItem.create({
      data: { publicationId: flat, group: 'DEAL:P-7', ref: JSON.stringify(['DEAL', 'P-7', null]), type: 'DEAL', name: 'CYBER MONDAY 2027', kind: 'Campaña tradicional', status: 'invited', join: 'price', start: day(41), finish: day(46), maxPrice: cyberList - 1, listPrice: cyberList, seenAt: now },
    });
    await adoptExisting(db, { accountId, productId, now });
    const bound = await db.promotionSlot.findUniqueOrThrow({ where: { id: reserve.slotId }, include: { items: true } });
    expect(bound).toMatchObject({ group: 'DEAL:P-7', name: 'CYBER MONDAY 2027', start: day(41), finish: day(46) });
    expect(bound.items.find((i) => i.publicationId === flat)).toMatchObject({ state: 'PLANNED', ref: JSON.stringify(['DEAL', 'P-7', null]) });
    expect(Number(bound.items.find((i) => i.publicationId === flat)!.price)).toBe(priceForMargin(eco(0, cyberList), 14));
    expect(bound.items.find((i) => i.publicationId === twelve)).toMatchObject({ state: 'OUT', reason: 'NOT_INVITED' });
  });

  it('en Manual, en una campaña del canal se puede entrar más tarde y salir antes: la app lo hace sola esos días', async () => {
    const { enrollManual } = await import('@/lib/promo/enroll');
    const { applyDue, dueActions } = await import('@/lib/promo/apply');
    await db.productPromotion.update({ where: { productId }, data: { mode: 'MANUAL' } });
    await invite(flat, 0);
    // La campaña va del día 10 al 17: se entra el 12 y se sale el 14.
    const r = await enrollManual(db, { accountId, input: { productId, kind: 'CAMPAIGN', group: 'DEAL:P-1', start: day(12), finish: day(14), rows: [{ publicationId: flat, by: 'MARGIN', value: 15 }] }, now });
    if (!r.saved) throw new Error('no guardó');
    expect(await db.promotionSlot.findUniqueOrThrow({ where: { id: r.slotId } })).toMatchObject({ start: day(12), finish: day(14) });
    // Fuera de la ventana del canal no se puede: queda en las fechas de la campaña.
    const wide = await enrollManual(db, { accountId, input: { productId, kind: 'CAMPAIGN', group: 'DEAL:P-1', start: day(1), finish: day(60), rows: [{ publicationId: flat, by: 'MARGIN', value: 15 }], overlap: 'keep' }, now });
    if (!wide.saved) throw new Error('no guardó');
    expect(await db.promotionSlot.findUniqueOrThrow({ where: { id: wide.slotId } })).toMatchObject({ start: day(10), finish: day(17) });
    await db.promotionSlot.delete({ where: { id: wide.slotId } });
    // No entra antes del 12, aunque la campaña ya empezó.
    expect(await dueActions(db, { accountId, joinLeadDays: 3, now: day(11) })).toEqual([]);
    const joined = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: day(12) });
    expect(joined.done.map((d) => [d.externalId, d.action, d.ok, d.state])).toEqual([['MLA1', 'ON', true, 'ON']]);
    // El canal la muestra adentro, y la campaña sigue hasta el 17: el 14 la app la saca.
    await db.channelPromotionItem.updateMany({ where: { publicationId: flat }, data: { status: 'active', canLeave: true } });
    sent.length = 0;
    expect((await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: day(13) })).done).toEqual([]);
    const left = await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now: day(14) });
    expect(left.done.map((d) => [d.externalId, d.action, d.ok, d.state])).toEqual([['MLA1', 'OFF', true, 'ENDED']]);
    expect(sent.map((x) => x.what)).toEqual(['leave']);
  });

  it('a los días mide el antes y el después y lo deja en la bitácora', async () => {
    const { generatePlan } = await import('@/lib/promo/plan');
    const { applyDue } = await import('@/lib/promo/apply');
    const { measureDue } = await import('@/lib/promo/measure');
    await generatePlan(db, { accountId, productId, now });
    await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
    const utc = (n: number) => new Date(Date.UTC(2026, 11, 1 + n));
    await db.publicationVisitDay.createMany({
      data: [-3, -2, -1].map((n) => ({ publicationId: flat, day: utc(n), visits: 10 })).concat([0, 1, 2].map((n) => ({ publicationId: flat, day: utc(n), visits: 30 }))),
    });
    // Todavía no llegó el día.
    expect((await measureDue(db, { accountId, budgetMs: 60_000, now: day(3) })).measured).toEqual([]);
    const m = await measureDue(db, { accountId, budgetMs: 60_000, now: day(9) });
    const mine = m.measured.find((x) => x.publicationId === flat)!;
    expect(mine.measurement).toMatchObject({ days: 7, before: { visits: 30, units: 0 }, after: { visits: 90, units: 0 } });
    const log = await db.promotionLog.findFirstOrThrow({ where: { publicationId: flat, kind: 'MEASURE' } });
    expect(log.text).toContain('visitas 30 → 90');
    // No se mide dos veces.
    expect((await measureDue(db, { accountId, budgetMs: 60_000, now: day(10) })).measured).toEqual([]);
  });

  it('desde Claude: set_promotion_mode trabaja por tandas, saltea los que ya están en el modo y dice cuáles quedan', async () => {
    const { PROMO_TOOLS } = await import('@/lib/mcp/promo-tools');
    const tool = PROMO_TOOLS.find((t) => t.name === 'set_promotion_mode')!;
    const ctx = { db, userId: null as unknown as string, access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- lo que devuelve cambia según el pedido
    const call = async (args: Record<string, unknown>): Promise<any> => tool.run(ctx, tool.input.parse({ cuenta: 'prueba', ...args }));
    // Cuatro productos más, en Manual, cada uno con su publicación.
    const storeId = (await db.store.findFirstOrThrow()).id;
    const pubs: string[] = [];
    for (let i = 0; i < 4; i++) {
      const p = await db.product.create({ data: { accountId, name: `Producto ${i + 1}`, replacementCost: COST } });
      const pub = await db.publication.create({ data: { productId: p.id, storeId, externalId: `MLA900000${i}`, title: `Producto ${i + 1}`, price: listOf(0), installments: 0, discount: 0, channelStatus: 'ACTIVE' } });
      await db.channelCopy.create({ data: { publicationId: pub.id, readAt: now, status: 'ACTIVE', installments: 0, price: listOf(0), discount: 0 } });
      pubs.push(pub.id);
    }
    // El reloj avanza de a saltos: en cada vuelta entra uno solo, como cuando cada producto tarda.
    let ticks = 0;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => 1_800_000_000_000 + ticks++ * 20_000);
    try {
      const seen: string[] = [];
      // Con solo_mostrar tampoco se cuelga: corta a tiempo y dice cuáles quedan.
      const preview = await call({ publicaciones: [flat, ...pubs], modo: 'automatico', solo_mostrar: true });
      expect(preview).toMatchObject({ vista_previa: true, productos_pedidos: 5, ya_estaban_en_ese_modo: 1, falta: true });
      expect(preview.productos.length + preview.quedan).toBe(4);
      expect(await db.productPromotion.count({ where: { mode: 'AUTO' } })).toBe(1);

      let turns = 0;
      for (;;) {
        ticks = 0;
        const r = await call({ publicaciones: [flat, ...pubs], modo: 'automatico' });
        turns++;
        const names = r.productos.map((x: { producto: string }) => x.producto);
        // Nunca repite uno que ya pasó.
        expect(names.filter((n: string) => seen.includes(n))).toEqual([]);
        seen.push(...names);
        expect(r.ya_estaban_en_ese_modo).toBe(1 + seen.length - names.length);
        if (!r.falta) break;
        // Lo que queda sirve para retomar: una publicación de cada producto.
        expect(r.productos_que_quedan).toHaveLength(r.quedan);
        expect(r.productos_que_quedan.every((x: { publicacion: string }) => /^MLA9/.test(x.publicacion))).toBe(true);
        expect(turns).toBeLessThan(8);
      }
      expect(turns).toBeGreaterThan(1);
      expect(seen.sort()).toEqual(['Producto 1', 'Producto 2', 'Producto 3', 'Producto 4']);
      expect(await db.productPromotion.count({ where: { mode: 'AUTO' } })).toBe(5);
      // Otra vuelta: no queda nada por hacer.
      expect(await call({ publicaciones: [flat, ...pubs], modo: 'automatico' })).toMatchObject({ productos: [], ya_estaban_en_ese_modo: 5 });
    } finally {
      clock.mockRestore();
    }
  });

  // La ventana de piso y techo, con los números de la cuenta: techo 25 %, piso 11 % en base y eventos y 5 % en picos. Datos inventados.
  describe('la ventana de piso y techo', () => {
    const window = async () => {
      const { savePromoSettings } = await import('@/lib/promo/settings');
      await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: 25, floorMarginPct: 5, rules: { floors: { basePct: 11, eventPct: 11 }, recipes: { GROWING: { base: true } } } });
    };
    // NAVIDAD, tradicional, ya corriendo, con la forma sin cuotas adentro al 10 %: como entró con las reglas de antes.
    const navidadAt10 = async () => {
      const { generatePlan } = await import('@/lib/promo/plan');
      const { applyDue } = await import('@/lib/promo/apply');
      const { savePromoSettings } = await import('@/lib/promo/settings');
      const { saveAccountParams } = await import('@/lib/promo/params');
      await savePromoSettings(db, { accountId, userId: null, healthyMarginPct: 10, floorMarginPct: 10, rules: { recipes: { GROWING: { base: false } } } });
      await saveAccountParams(db, { accountId, patch: { maxDiscountPct: 45 }, userId: null });
      await db.channelPromotionItem.create({
        data: { publicationId: flat, group: 'DEAL:NAV', ref: JSON.stringify(['DEAL', 'NAV', null]), type: 'DEAL', name: 'NAVIDAD', kind: 'Campaña tradicional', status: 'invited', join: 'price', start: day(-1), finish: day(10), maxPrice: listOf(0) - 1, minPrice: 1000, listPrice: listOf(0), seenAt: now },
      });
      await generatePlan(db, { accountId, productId, now });
      await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
      const slot = await db.promotionSlot.findFirstOrThrow({ where: { productId, group: 'DEAL:NAV' } });
      const item = await db.promotionSlotItem.findFirstOrThrow({ where: { slotId: slot.id, publicationId: flat } });
      const at10 = priceForMargin(eco(0, listOf(0)), 10)!;
      expect(Number(item.price)).toBe(at10);
      await db.channelPromotionItem.updateMany({ where: { group: 'DEAL:NAV' }, data: { status: 'active', price: item.price } });
      await window();
      sent.length = 0;
      return { slotId: slot.id, itemId: item.id, at10 };
    };
    // Un competidor que, con el 10 % por encima que piden las reglas, deja esa rentabilidad en la forma sin cuotas.
    const competitorAt = async (marginPct: number) => {
      await db.productPromotion.update({ where: { productId }, data: { competition: 'PRICE_FIGHT', manual: ['lifecycle', 'competition'] } });
      await db.competitorListing.create({ data: { publicationId: flat, title: 'El más barato', listPrice: Math.round(priceForMargin(eco(0, listOf(0)), marginPct)! / 1.1), position: 0 } });
    };

    it('con competencia: la campaña en curso pasa de 10 % a quedar arriba del competidor: sale y vuelve a entrar a ese precio', async () => {
      const { generatePlan } = await import('@/lib/promo/plan');
      const { applyDue } = await import('@/lib/promo/apply');
      const { loadProductGrid } = await import('@/lib/promo/view');
      const { slotId, itemId, at10 } = await navidadAt10();
      await competitorAt(20.85);
      const preview = await generatePlan(db, { accountId, productId, now, preview: true, readjustEvents: true });
      const change = preview.readjust!.find((r) => r.publicationId === flat)!;
      expect(change).toMatchObject({ result: 'leave', type: 'DEAL', before: { price: at10 }, confirm: false, sought: { why: 'COMPETITION' } });
      expect(change.sought.marginPct).toBeGreaterThan(20.5);
      expect(change.sought.marginPct).toBeLessThan(21.2);
      expect(change.after!.price).toBe(priceForMargin(eco(0, listOf(0)), change.sought.marginPct)!);
      // Solo mostrar no guarda nada.
      expect((await db.promotionSlotItem.findUniqueOrThrow({ where: { id: itemId } })).repriceTo).toBeNull();

      await generatePlan(db, { accountId, productId, now, readjustEvents: true });
      expect(await db.promotionSlot.findUniqueOrThrow({ where: { id: slotId } })).toMatchObject({ targetWhy: 'COMPETITION', strict: false });
      // Subir no es un cambio de precio: sale sin quedar como decisión a mano.
      expect(await db.promotionSlotItem.findUniqueOrThrow({ where: { id: itemId } })).toMatchObject({ state: 'OUT', reason: 'REEVALUATE', repriceTo: null });
      expect(sent).toContainEqual({ what: 'leave', publicationId: flat, value: expect.anything() });
      // Cuando el canal la invita de nuevo, la corrida la reinscribe al precio de las reglas.
      await db.channelPromotionItem.updateMany({ where: { group: 'DEAL:NAV', publicationId: flat }, data: { status: 'invited', join: 'price', price: null } });
      await generatePlan(db, { accountId, productId, now });
      await applyDue(db, { accountId, auto: true, userId: null, budgetMs: 60_000, now });
      expect(sent).toContainEqual({ what: 'join', publicationId: flat, value: change.after!.price });
      expect(sent.filter((x) => x.what === 'reprice')).toEqual([]);
      // La base también queda arriba del competidor, no en el techo.
      const base = await db.promotionSlot.findFirstOrThrow({ where: { productId, layer: 'BASE' }, orderBy: { start: 'asc' } });
      expect(Number(base.targetMarginPct)).toBe(change.sought.marginPct);
      // La grilla dice qué buscó la campaña y por qué.
      const grid = (await loadProductGrid(db, accountId, productId, now))!;
      expect(grid.columns.find((c) => c.group === 'DEAL:NAV')).toMatchObject({ targetWhy: 'COMPETITION', targetMarginPct: change.sought.marginPct });
    });

    it('sin competencia: va al techo, 25 %, o a lo más alto que acepte la campaña', async () => {
      const { generatePlan } = await import('@/lib/promo/plan');
      await navidadAt10();
      const free = await generatePlan(db, { accountId, productId, now, preview: true, readjustEvents: true });
      const a = free.readjust!.find((r) => r.publicationId === flat)!;
      expect(a).toMatchObject({ result: 'leave', sought: { marginPct: 25, why: 'CEILING' } });
      expect(a.after!.price).toBe(priceForMargin(eco(0, listOf(0)), 25)!);
      // La campaña no acepta más que el precio que deja 20 %: va a ese, no queda afuera.
      const top = priceForMargin(eco(0, listOf(0)), 20)!;
      await db.channelPromotionItem.updateMany({ where: { group: 'DEAL:NAV' }, data: { maxPrice: top } });
      const capped = await generatePlan(db, { accountId, productId, now, preview: true, readjustEvents: true });
      const b = capped.readjust!.find((r) => r.publicationId === flat)!;
      expect(b).toMatchObject({ result: 'leave', sought: { marginPct: 25, why: 'CEILING' }, after: { price: top } });
      expect(b.after!.marginPct).toBeGreaterThanOrEqual(20);
      expect(b.after!.marginPct).toBeLessThan(25);
    });

    it('con el competidor muy abajo va al piso de los eventos, 11 %', async () => {
      const { generatePlan } = await import('@/lib/promo/plan');
      await navidadAt10();
      await competitorAt(2);
      const r = await generatePlan(db, { accountId, productId, now, preview: true, readjustEvents: true });
      const c = r.readjust!.find((x) => x.publicationId === flat)!;
      expect(c).toMatchObject({ result: 'leave', sought: { marginPct: 11, why: 'FLOOR' } });
      expect(c.after!.price).toBe(priceForMargin(eco(0, listOf(0)), 11)!);
    });

    it('una campaña nueva que pide bajar más que el techo entra a lo más alto que acepte; si eso deja menos que el piso, queda afuera', async () => {
      const { generatePlan } = await import('@/lib/promo/plan');
      await window();
      // HOT SALE acepta como mucho el precio que deja 16 %: no llega al techo, pero deja más que el piso.
      await invite(flat, 0);
      await generatePlan(db, { accountId, productId, now });
      const slot = await db.promotionSlot.findFirstOrThrow({ where: { productId, group: 'DEAL:P-1' }, include: { items: true } });
      expect(slot).toMatchObject({ targetWhy: 'CEILING', strict: false });
      expect(Number(slot.targetMarginPct)).toBe(25);
      const item = slot.items.find((i) => i.publicationId === flat)!;
      expect(item).toMatchObject({ state: 'PLANNED', capped: true });
      expect(Number(item.marginPct)).toBeGreaterThanOrEqual(16);
      expect(Number(item.marginPct)).toBeLessThan(17);
      // Si el tope de la campaña deja 8 %, menos que el piso de 11 % de los eventos, no se inscribe.
      await db.channelPromotionItem.updateMany({ where: { group: 'DEAL:P-1' }, data: { maxPrice: priceForMargin(eco(0, listOf(0)), 8)! } });
      await generatePlan(db, { accountId, productId, now });
      const low = await db.promotionSlotItem.findFirstOrThrow({ where: { slotId: slot.id, publicationId: flat } });
      expect(low).toMatchObject({ state: 'OUT', reason: 'BELOW_FLOOR' });
      expect(low.reasonText).toContain('menos que el piso de 11 %');
    });

    it('la relámpago también mira a la competencia, y nunca baja de su piso de 5 %', async () => {
      const { generatePlan } = await import('@/lib/promo/plan');
      await window();
      await competitorAt(9);
      await db.channelPromotionItem.create({
        data: { publicationId: flat, group: 'LIGHTNING:R-9', ref: JSON.stringify(['LIGHTNING', 'R-9', null]), type: 'LIGHTNING', name: 'Relámpago', kind: 'Oferta relámpago', status: 'invited', join: 'price', start: day(2), finish: new Date(day(2).getTime() + 6 * 3_600_000), maxPrice: listOf(0) - 1, minPrice: 1000, listPrice: listOf(0), stockMin: 1, seenAt: now },
      });
      await generatePlan(db, { accountId, productId, now });
      const slots = await db.promotionSlot.findMany({ where: { productId }, orderBy: { start: 'asc' } });
      // La base frena en su piso, 11 %; el pico sigue al competidor hasta 9 %, entre su piso de 5 % y el techo.
      expect(Number(slots.find((x) => x.layer === 'BASE')!.targetMarginPct)).toBe(11);
      const peak = slots.find((x) => x.layer === 'PEAK')!;
      expect(peak).toMatchObject({ targetWhy: 'COMPETITION' });
      expect(Number(peak.targetMarginPct)).toBeGreaterThan(8.5);
      expect(Number(peak.targetMarginPct)).toBeLessThan(9.5);
    });
  });
});
