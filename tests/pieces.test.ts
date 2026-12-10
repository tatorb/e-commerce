import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { flexWanted, type BranchLike } from '@/domain/branches';
import { normalizeText } from '@/domain/catalog-data';
import { checkCost } from '@/domain/insur';
import { buyerPieces, checkPieces, costFactor, fieldPieces, isQuantityField, kitPieces, parseBocas, piecesAgainstInsur, priceForPieces, titlePieces } from '@/domain/pieces';
import { PRICING_DEFAULTS } from '@/domain/pricing';
import { proposeCompetition } from '@/domain/promo/classify';
import { priceForMargin } from '@/domain/promo/entry';
import { DEFAULT_RULES } from '@/domain/promo/rules';
import { stockSlots, type StockSource } from '@/domain/stock';
import type { ChannelOrder } from '@/channels/sales';

// Las piezas en tres niveles: las bocas del artículo de Insur, las piezas por
// unidad del producto y las unidades por venta de la publicación. Y todo el
// circuito que tiene que respetar las unidades por venta. Datos inventados.

const url = process.env.TEST_DATABASE_URL;

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://sin-base@localhost/sin-base';
});

const { approveInsur, approveInsurCosts, closeRun, loadInsurScreen, openRun, parseArticles, receiveArticles, soldSince, DEFAULT_CUTOFF, insurProductData } = await import('@/lib/insur');
const { recordOrder } = await import('@/lib/stock');
const { planFor, PLAN_SELECT, productStockOf } = await import('@/lib/stock-plan');
const { priceGroups, loadPriceStep } = await import('@/lib/pricing');
const { setUnitsPerSale } = await import('@/lib/units-per-sale');
const { pieceDifferences, publicationPieces, setPiecesPerUnit, insurPieceWarnings } = await import('@/lib/pieces');

describe('las piezas, sin la base', () => {
  it('las bocas de Insur se leen como número solo si son una cantidad de piezas', () => {
    expect(parseBocas('1')).toBe(1);
    expect(parseBocas(' 4 ')).toBe(4);
    expect(parseBocas('6 bocas')).toBe(6);
    expect(parseBocas('4Ltrs')).toBeNull();
    expect(parseBocas('')).toBeNull();
    expect(parseBocas(null)).toBeNull();
    expect(parseBocas('0')).toBeNull();
  });

  it('contra Insur: sin cargar se toma de bocas; si no coincide o no se lee, avisa y no pisa nada', () => {
    const rows = (...bocas: (string | null)[]) => bocas.map((b, i) => ({ code: `CA-1 ${i}`, bocas: b }));
    expect(piecesAgainstInsur(null, rows('1', '1'))).toEqual({ state: 'fill', pieces: 1 });
    expect(piecesAgainstInsur(4, rows('4'))).toEqual({ state: 'ok', pieces: 4 });
    expect(piecesAgainstInsur(null, [])).toEqual({ state: 'ok', pieces: null });
    // Sin bocas en Insur no hay de dónde tomarlo, y no es un aviso.
    expect(piecesAgainstInsur(null, rows(null))).toEqual({ state: 'ok', pieces: null });
    const differs = piecesAgainstInsur(4, rows('1'));
    expect(differs.state).toBe('warn');
    expect(differs.state === 'warn' && differs.warnings[0]).toContain('Las piezas por unidad del producto (4) no coinciden con las bocas del artículo CA-1 0 de Insur (1)');
    const unreadable = piecesAgainstInsur(null, rows('4Ltrs'));
    expect(unreadable.state === 'warn' && unreadable.warnings[0]).toContain('("4Ltrs") no se pueden leer como un número de piezas');
    // Dos medidas con bocas distintas: no se toma ninguna.
    expect(piecesAgainstInsur(null, rows('1', '4')).state).toBe('warn');
  });

  it('lo que recibe el comprador es piezas por unidad por unidades por venta', () => {
    expect(buyerPieces(1, 4)).toBe(4);
    expect(buyerPieces(4, 1)).toBe(4);
    expect(buyerPieces(null, 6)).toBe(6);
    expect(buyerPieces(2, 3)).toBe(6);
  });

  it('la cantidad que dicen el dato de catálogo, el contenido del kit y el título', () => {
    expect(isQuantityField('UNITS_PER_PACKAGE')).toBe(true);
    expect(isQuantityField('units_per_pack')).toBe(true);
    expect(isQuantityField('CYLINDERS_NUMBER')).toBe(false);
    expect(fieldPieces('4')).toBe(4);
    expect(fieldPieces('4 unidades')).toBe(4);
    expect(fieldPieces('75 mm')).toBeNull();
    expect(kitPieces('4 camisas de cilindro')).toEqual([4]);
    expect(kitPieces('1 placa, 1 disco y 1 rulemán de empuje')).toEqual([1]);
    expect(kitPieces('4 pistones\n4 pernos\n8 seguros')).toEqual([4, 8]);
    expect(kitPieces('Camisas de 75 mm de interior, motor 1.6')).toEqual([]);
    expect(titlePieces('Camisas Peugeot 1.6 Hdi Diesel Motor Dv6 1600 (juego X 4)')).toBe(4);
    expect(titlePieces('Camisas Peugeot Motor Dv6 1.6 Hdi Diesel (juego X 4 Uds)')).toBe(4);
    expect(titlePieces('Kit De 6 Pistones Motor Uno')).toBe(6);
    expect(titlePieces('Pistones Motor Uno 4 Unidades')).toBe(4);
    // El vehículo y el motor no son una cantidad.
    expect(titlePieces('Juego Camisas Peugeot Partner 307 206 1.6 Hdi 16v Dv6 Esteem')).toBeNull();
    expect(titlePieces('Embrague Toyota Hilux 4x4 2.5 Td')).toBeNull();
    expect(titlePieces('Aros Motor 1.6 16v X 75 Mm')).toBeNull();
    expect(titlePieces('Kit Embrague Motor Uno 3 Piezas')).toBeNull();
    expect(titlePieces('Sincronizado Caja De 5 Velocidades')).toBeNull();
    expect(titlePieces('Aros Motor Uno X 16 Valvulas')).toBeNull();
  });

  it('el caso de la camisa: bocas 1, unidades por venta 1, y el catálogo y el kit dicen 4', () => {
    const base = {
      piecesPerUnit: 1,
      catalog: [{ field: 'UNITS_PER_PACKAGE', name: 'Cantidad de camisas de cilindro', value: '4' }],
      kitContents: '4 camisas de cilindro',
      title: 'Juego Camisas Peugeot Partner 307 206 1.6 Hdi 16v Dv6 Esteem',
    };
    const wrong = checkPieces({ ...base, unitsPerSale: 1 });
    expect(wrong).toMatchObject({ buyerPieces: 1, differs: ['catalog', 'kit'], suggestedUnitsPerSale: 4, title: null, kit: [4] });
    expect(wrong.warnings[0]).toBe('El dato de catálogo "Cantidad de camisas de cilindro" dice 4 y el comprador recibe 1 (1 pieza por unidad × 1 unidad por venta).');
    // Con las unidades por venta en 4, coincide todo.
    expect(checkPieces({ ...base, unitsPerSale: 4 })).toMatchObject({ buyerPieces: 4, differs: [], warnings: [], suggestedUnitsPerSale: null });
    // Si la unidad del producto ya es el juego (bocas 4), con unidades por venta 1 también coincide.
    expect(checkPieces({ ...base, piecesPerUnit: 4, unitsPerSale: 1 })).toMatchObject({ buyerPieces: 4, differs: [] });
    // Un título con otra cantidad avisa.
    expect(checkPieces({ ...base, unitsPerSale: 4, title: 'Camisas Motor Uno Juego X 6' })).toMatchObject({ differs: ['title'] });
    // Sin las piezas por unidad cargadas se toma 1, y lo dice.
    expect(checkPieces({ ...base, piecesPerUnit: null, unitsPerSale: 1 }).warnings[0]).toContain('sin cargar, se toma 1');
  });

  it('un costo que es casi exactamente un número entero de veces el otro parece de otra unidad', () => {
    expect(costFactor(10_425.5, 41_702)).toEqual({ factor: 4, bigger: 'app' });
    expect(costFactor(41_702, 10_425.5)).toEqual({ factor: 4, bigger: 'insur' });
    expect(costFactor(100, 606)).toEqual({ factor: 6, bigger: 'app' });
    // Un aumento cualquiera no es un factor.
    expect(costFactor(150, 321)).toBeNull();
    expect(costFactor(100, 130)).toBeNull();
    expect(costFactor(100, 250)).toBeNull();
    const c = checkCost({ cost: 100, current: 400 });
    expect(c).toMatchObject({ apply: false, against: 'lower', pending: 100, factor: { factor: 4, bigger: 'app' } });
    expect(c.apply === false && c.reason).toContain('El costo de la app es casi exactamente 4 veces el de Insur: parece costo por juego contra costo por unidad.');
    // Sin factor, el motivo de siempre.
    expect(checkCost({ cost: 321, current: 150 })).toMatchObject({ reason: 'El costo de Insur es más de 30 % mayor que el que ya tiene la app: hay que aprobarlo.' });
    // El motivo no lleva montos.
    expect(JSON.stringify(c)).not.toContain('400');
  });

  it('la competencia se compara por pieza', () => {
    // Uno que vende la camisa suelta a 29.000, contra nuestro juego de 4.
    expect(priceForPieces(29_000, 1, 4)).toBe(116_000);
    // Uno que vende el juego de 6 a 120.000, contra nuestro juego de 4.
    expect(priceForPieces(120_000, 6, 4)).toBe(80_000);
    // Sin saber cuántas vende, o si vende las mismas, queda igual.
    expect(priceForPieces(90_850, null, 4)).toBe(90_850);
    expect(priceForPieces(90_850, 4, 4)).toBe(90_850);
    const rules = DEFAULT_RULES.classify;
    const facts = { ageDays: 200, units90: 0, units30: 0, unitsClearance: 0, stock: null, flatPrice: 102_614 };
    // Sin llevarlo a las mismas piezas parecería 72 % más barato: pelea por precio.
    expect(proposeCompetition({ ...facts, competitorPrice: 29_000 }, rules)).toMatchObject({ value: 'PRICE_FIGHT' });
    // Por pieza está 13 % por encima: no pelea.
    expect(proposeCompetition({ ...facts, competitorPrice: priceForPieces(29_000, 1, 4) }, rules)).toMatchObject({ value: null });
  });

  it('Flex por stock mira lo que alcanza para vender: con 3 unidades de un juego de 4 no hay stock', () => {
    const norte: BranchLike = { id: 'n', name: 'Norte', flex: true, position: 0 } as BranchLike;
    const slots = stockSlots([]);
    const source: StockSource = { kind: 'INDIVIDUAL', product: { id: 'p', name: 'Camisa', slots, stock: { [slots[0].key]: 40 } }, units: 4 };
    const inNorte = (n: number) => [{ branch: norte, stock: new Map([['p', { [slots[0].key]: n }]]) }];
    expect(flexWanted(source, [null], inNorte(3))).toMatchObject({ on: false });
    expect(flexWanted(source, [null], inNorte(4))).toMatchObject({ on: true });
  });
});

describe.skipIf(!url)('las piezas en la base', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  let accountId = '';
  let storeId = '';
  const userId = 'persona';
  const now = new Date('2026-11-21T10:00:00Z');
  const later = (minutes: number) => new Date(now.getTime() + minutes * 60_000);
  const QUANTITY = 'Cantidad de camisas de cilindro';

  afterAll(async () => {
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE accounts, users, channels CASCADE');
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'insur', name: 'Cuenta de prueba' } })).id;
    storeId = (await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA', salesSince: new Date('2026-11-01T00:00:00Z') } })).id;
    await db.user.create({ data: { id: userId, email: 'persona@ejemplo.com', name: 'Persona', isAdmin: true } });
  });

  type Sent = { id: number; codigo: string; cba: number; sf: number; costo: number; bocas: string | null; precodigo: string };
  const run = async (list: Sent[], at = now) => {
    const opened = await openRun(db, { accountId, userId, origin: 'boton', preview: false, read: 100, now: at });
    const articles = parseArticles(
      list.map((a) => ({
        id: a.id,
        codigo: a.codigo,
        medida: '-',
        marca: 'Marca Uno',
        rubro: 'Rubro',
        detalle: `Detalle de ${a.codigo}`,
        bocas: a.bocas,
        stock_cordoba: a.cba,
        stock_santa_fe: a.sf,
        costo: a.costo,
        costo_sospechoso: false,
        ficha: { precodigo: a.precodigo, detalle_articulo_id: 41, detalle: 'Ficha', bocas: a.bocas },
      })),
    );
    await receiveArticles(db, { accountId, runId: opened.runId, userId, articles, now: at });
    return closeRun(db, { accountId, runId: opened.runId, userId, durationMs: 1000, pendingFichas: 0, fichaFields: [], now: at });
  };
  const order = (orderId: string, listingId: string, quantity: number, extra: Partial<ChannelOrder> = {}): ChannelOrder => ({
    orderId,
    sellerId: '7',
    orderedAt: '2026-11-20T10:00:00.000-03:00',
    counts: true,
    cancelled: false,
    delivered: false,
    lines: [{ listingId, variationId: null, sku: null, quantity }],
    ...extra,
  });

  /** La camisa: el producto con el costo del juego, y la publicación del juego de 4 con sus dos formas de cobro y unidades por venta 1. */
  const camisa = async (opts: { pieces?: number | null; cost?: number } = {}) => {
    const p = await db.product.create({
      data: { accountId, name: 'Camisa CA-1', partNumber: 'CA-1', brand: 'Marca Uno', kitContents: '4 camisas de cilindro', piecesPerUnit: opts.pieces ?? null, stockSince: new Date('2026-11-01T00:00:00Z') },
    });
    await db.productStock.create({ data: { productId: p.id, key: '', quantity: 43 } });
    await db.productCost.create({ data: { productId: p.id, key: '', cost: opts.cost ?? 400 } });
    const pub = async (externalId: string, installments: number, mainOptionId: string | null) => {
      const row = await db.publication.create({
        data: { productId: p.id, storeId, externalId, title: 'Juego Camisas Motor Uno', mainOptionId, installments, channelStatus: 'ACTIVE', attributes: [{ name: QUANTITY, value: '4' }] },
      });
      await db.channelCopy.create({
        data: { publicationId: row.id, readAt: new Date('2026-11-10T00:00:00Z'), status: 'ACTIVE', quantity: 43, installments, attributes: [{ name: QUANTITY, value: '4' }], attributeIds: { [normalizeText(QUANTITY)]: { id: 'UNITS_PER_PACKAGE', multiple: false } } },
      });
      return row.id;
    };
    const main = await pub('MLA1', 0, null);
    const option = await pub('MLA2', 12, main);
    return { productId: p.id, main, option };
  };
  const article = (over: Partial<Sent> = {}): Sent => ({ id: 1, codigo: 'CA-1', cba: 20, sf: 23, costo: 100, bocas: '1', precodigo: 'CA-1', ...over });
  const stockOf = async (productId: string) => (await db.productStock.findUniqueOrThrow({ where: { productId_key: { productId, key: '' } } })).quantity;
  const planned = async (id: string) => {
    const plan = planFor(await db.publication.findUniqueOrThrow({ where: { id }, select: PLAN_SELECT }));
    return plan.managed ? plan.lines[0].quantity : plan.reason;
  };

  it('la camisa, de punta a punta: bocas, costo por juego, vista previa, ventas viejas, cantidades y costo de la publicación', async () => {
    const c = await camisa();
    await approveInsur(db, { accountId, userId, now });
    expect(DEFAULT_CUTOFF.getTime()).toBeLessThan(new Date('2026-11-20T13:00:00Z').getTime());

    // ── Nivel 1 a 2: la lectura de Insur completa las piezas por unidad con las bocas, y el costo queda sospechoso con el motivo.
    const first = await run([article()]);
    expect((await db.product.findUniqueOrThrow({ where: { id: c.productId } })).piecesPerUnit).toBe(1);
    expect(first.summary.piecesFilled).toBe(1);
    expect(first).toMatchObject({ costChanges: 0, suspicious: 1 });
    expect(first.summary.suspicious[0].reason).toContain('El costo de la app es casi exactamente 4 veces el de Insur: parece costo por juego contra costo por unidad.');
    expect(await stockOf(c.productId)).toBe(43);

    // ── Nivel 2 a 3: la publicación dice 4 y vende de a 1. Con la vista previa: 43 unidades son 43 "juegos" hoy y 10 de verdad.
    const before = await pieceDifferences(db, accountId);
    expect(before).toHaveLength(1);
    expect(before[0]).toMatchObject({ product: 'Camisa CA-1', piecesPerUnit: 1, insurWarnings: [], bocas: [{ code: 'CA-1', bocas: '1' }] });
    expect(before[0].publications.map((p) => [p.externalId, p.main, p.check.differs, p.check.suggestedUnitsPerSale, p.preview])).toEqual([
      ['MLA1', true, ['catalog', 'kit'], 4, { stockUnits: 43, now: 43, withSuggested: 10 }],
      ['MLA2', false, ['catalog', 'kit'], 4, { stockUnits: 43, now: 43, withSuggested: 10 }],
    ]);
    const one = await publicationPieces(db, accountId, c.main);
    expect(one!.check).toMatchObject({ buyerPieces: 1, catalog: { field: 'UNITS_PER_PACKAGE', pieces: 4 } });

    // ── Una venta hecha con unidades por venta 1: la app descontó 1.
    await recordOrder(db, { storeId, order: order('9001', 'MLA1', 1), flex: false });
    expect(await stockOf(c.productId)).toBe(42);
    expect((await soldSince(db, accountId, DEFAULT_CUTOFF)).units).toBe(1);

    // ── Se corrigen las unidades por venta: van a todas las formas de cobro, y a cada una le toca el stock dividido por 4, para abajo.
    await setUnitsPerSale(db, { accountId, publicationId: c.main, units: 4, userId });
    expect(await db.publication.findMany({ where: { productId: c.productId }, orderBy: { externalId: 'asc' }, select: { unitsPerSale: true } })).toEqual([{ unitsPerSale: 4 }, { unitsPerSale: 4 }]);
    expect(await planned(c.main)).toBe(10);
    expect(await planned(c.option)).toBe(10);
    expect(productStockOf(await db.publication.findUniqueOrThrow({ where: { id: c.option }, select: PLAN_SELECT }))).toBe(10);

    // ── La venta anterior al cambio ahora resta 4: del depósito salió el juego entero.
    expect(await soldSince(db, accountId, DEFAULT_CUTOFF)).toMatchObject({ sales: 1, units: 4 });
    await run([article()], later(60));
    // 20 + 23 de Insur, menos las 4 de la venta: 39, que alcanzan para 9 juegos.
    expect(await stockOf(c.productId)).toBe(39);
    expect(await planned(c.main)).toBe(9);
    expect(await planned(c.option)).toBe(9);

    // ── Una venta nueva descuenta 4 y, cancelada, las devuelve.
    await recordOrder(db, { storeId, order: order('9002', 'MLA2', 2), flex: false });
    expect(await stockOf(c.productId)).toBe(31);
    expect((await soldSince(db, accountId, DEFAULT_CUTOFF)).units).toBe(12);
    await recordOrder(db, { storeId, order: order('9002', 'MLA2', 2, { cancelled: true, counts: false }), flex: false });
    expect(await stockOf(c.productId)).toBe(39);
    expect((await soldSince(db, accountId, DEFAULT_CUTOFF)).units).toBe(4);

    // ── Ya coincide todo: no queda ninguna diferencia.
    expect(await pieceDifferences(db, accountId)).toEqual([]);

    // ── El costo: aprobado el de Insur (por camisa), el de la publicación es el de una unidad por las 4.
    expect((await approveInsurCosts(db, { accountId, all: true })).approved).toHaveLength(1);
    const [group] = await priceGroups(db, c.main);
    expect(group).toMatchObject({ unitCost: 100, unitsPerSale: 4, cost: 400 });
    // Y la corrida siguiente ya no lo marca.
    expect(await run([article()], later(120))).toMatchObject({ suspicious: 0 });
  });

  it('las piezas por unidad cargadas no se pisan: si no coinciden con las bocas, o las bocas no se leen, avisa', async () => {
    const c = await camisa({ pieces: 4 });
    await approveInsur(db, { accountId, userId, now });
    const r = await run([article()]);
    expect(r.summary.piecesFilled).toBe(0);
    expect((await db.product.findUniqueOrThrow({ where: { id: c.productId } })).piecesPerUnit).toBe(4);
    const warning = 'Las piezas por unidad del producto (4) no coinciden con las bocas del artículo CA-1 de Insur (1): el stock y el costo que trae Insur están en esa unidad.';
    // En el producto, en los datos de Insur de la publicación y en la pantalla Sistema de Insur.
    expect(await insurPieceWarnings(db, accountId, c.productId)).toEqual([warning]);
    expect((await insurProductData(db, { accountId, productId: c.productId }))!.warnings).toContain(warning);
    expect((await publicationPieces(db, accountId, c.main))!.insurWarnings).toEqual([warning]);
    expect((await loadInsurScreen(db, accountId)).pieces).toMatchObject([{ product: 'Camisa CA-1', piecesPerUnit: 4, warnings: [warning] }]);
    expect((await pieceDifferences(db, accountId))[0]).toMatchObject({ insurWarnings: [warning], publications: [] });

    // Se corrige a mano: deja de avisar.
    expect(await setPiecesPerUnit(db, { accountId, productId: c.productId, pieces: 1 })).toBe(1);
    expect(await insurPieceWarnings(db, accountId, c.productId)).toEqual([]);
    await expect(setPiecesPerUnit(db, { accountId, productId: c.productId, pieces: 0 })).rejects.toThrow('número entero de 1 en adelante');

    // Bocas con texto: no se toma, y avisa.
    await db.product.update({ where: { id: c.productId }, data: { piecesPerUnit: null } });
    const text = await run([article({ bocas: '4Ltrs' })], later(60));
    expect(text.summary.piecesFilled).toBe(0);
    expect((await db.product.findUniqueOrThrow({ where: { id: c.productId } })).piecesPerUnit).toBeNull();
    expect((await insurPieceWarnings(db, accountId, c.productId))[0]).toContain('("4Ltrs") no se pueden leer como un número de piezas');
    expect((await loadInsurScreen(db, accountId)).pieces).toHaveLength(1);
  });

  it('la competencia por pieza: en el paso Precio, en la regla de pelea por precio y en el precio a igualar; y el control de stock de promociones mira los juegos', async () => {
    const { classifyAccount } = await import('@/lib/promo/classify');
    const { loadProductPromo } = await import('@/lib/promo/product');
    const params = { ...PRICING_DEFAULTS, shipping: 0 };
    const list = priceForMargin({ cost: 400, params, plan: 0, listPrice: null }, 45)!;
    const v = { sku: 'CA-2-00', measure: 'STD' };
    const p = await db.product.create({
      data: { accountId, name: 'Camisa CA-2', brand: 'Marca Uno', piecesPerUnit: 1, replacementCost: 100, stockSince: new Date('2026-11-01T00:00:00Z'), variants: { create: [{ ...v, position: 0 }] } },
    });
    const [slot] = stockSlots([v]);
    await db.productStock.create({ data: { productId: p.id, key: slot.key, label: slot.label, quantity: 42 } });
    const pub = await db.publication.create({ data: { productId: p.id, storeId, externalId: 'MLA5', title: 'Juego Camisas', price: list, installments: 0, discount: 0, unitsPerSale: 4, channelStatus: 'ACTIVE' } });
    await db.channelCopy.create({ data: { publicationId: pub.id, readAt: now, status: 'ACTIVE', installments: 0, price: list, discount: 0, quantity: 10, details: { skus: [v.sku] } } });
    await db.productPromotion.create({ data: { productId: p.id, mode: 'AUTO', lifecycle: 'GROWING', manual: ['lifecycle'] } });
    // Un competidor que vende la camisa suelta a un tercio de nuestro juego: por pieza es más caro.
    const single = Math.round(list / 3);
    await db.competitorListing.create({ data: { publicationId: pub.id, title: 'Camisa suelta', listPrice: single, pieces: 1, position: 0 } });

    const classified = (await classifyAccount(db, { accountId, apply: false, now: new Date('2026-12-01T15:00:00Z') })).products[0];
    expect(classified.facts.competitorPrice).toBe(single * 4);
    expect(classified.competition).toMatchObject({ proposed: null });
    const promo = (await loadProductPromo(db, accountId, p.id))!;
    expect(promo.competitor).toMatchObject({ price: single * 4, pieces: 1, ourPieces: 4 });
    // El control de stock: 42 unidades de a 4 son 10 para vender.
    expect(promo.options.map((o) => o.stock)).toEqual([10]);
    // El costo de la promoción es el de una unidad por las 4.
    expect(promo.options[0].eco.cost).toBe(400);

    const step = (await loadPriceStep(db, accountId, pub.id))!;
    expect(step.pieces).toEqual({ perUnit: 1, unitsPerSale: 4, buyer: 4 });
    expect(step.competitors[0]).toMatchObject({ pieces: 1, offer: { listPrice: single * 4 } });
    expect(step.competitors[0].piecesNote).toContain('Vende 1 pieza');

    // Sin las piezas del competidor, se compara como antes: parece mucho más barato y pelea por precio.
    await db.competitorListing.updateMany({ data: { pieces: null } });
    expect((await classifyAccount(db, { accountId, apply: false, now: new Date('2026-12-01T15:00:00Z') })).products[0].competition).toMatchObject({ proposed: 'PRICE_FIGHT' });
    expect((await loadProductPromo(db, accountId, p.id))!.competitor).toMatchObject({ price: single });
  });
});
