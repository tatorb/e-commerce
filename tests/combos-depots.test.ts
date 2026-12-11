import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { available, shownAvailable, stockSlots, type StockProduct, type StockSource } from '@/domain/stock';

// Los combos: su stock por depósito, su costo, que sale de sus piezas, la ficha
// que hereda un combo de una sola pieza, y crearlos desde Registro de
// productos. Datos inventados.

const url = process.env.TEST_DATABASE_URL;

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://sin-base@localhost/sin-base';
});

const { costLines, COST_SELECT, setProductCosts } = await import('@/lib/costs');
const { priceGroups } = await import('@/lib/pricing');
const { planFor, PLAN_SELECT } = await import('@/lib/stock-plan');
const { setComboItems, setProductKind } = await import('@/domain/combos');
const { updateResearch } = await import('@/domain/research');
const { updateProductInfo } = await import('@/domain/product-info');
const { createShootProduct, searchShootPieces } = await import('@/lib/shoot');

describe('lo que se vende junto sale de un solo depósito', () => {
  const slots = stockSlots([]);
  const key = slots[0].key;
  const piece = (id: string, total: number, branches?: Record<string, number>): StockProduct => ({
    id,
    name: id,
    slots,
    stock: { [key]: total },
    ...(branches ? { branches: Object.fromEntries(Object.entries(branches).map(([b, n]) => [b, { [key]: n }])) } : {}),
  });

  it('un combo cuenta los que se arman enteros en cada depósito, sin mezclar piezas de dos', () => {
    const combo = (a: StockProduct, b: StockProduct): StockSource => ({ kind: 'COMBO', parts: [{ product: a, quantity: 1 }, { product: b, quantity: 1 }] });
    // Una pieza solo en Córdoba y la otra solo en Santa Fe: no se arma ninguno.
    expect(available(combo(piece('a', 1, { cba: 1, sf: 0 }), piece('b', 1, { cba: 0, sf: 1 })), null)).toBe(0);
    // Las dos en Córdoba: uno.
    expect(available(combo(piece('a', 1, { cba: 1, sf: 0 }), piece('b', 1, { cba: 1, sf: 0 })), null)).toBe(1);
    // 3 y 2 en Córdoba, 1 y 4 en Santa Fe: 2 más 1.
    expect(available(combo(piece('a', 4, { cba: 3, sf: 1 }), piece('b', 6, { cba: 2, sf: 4 })), null)).toBe(3);
    // Sin depósitos, con el total, como siempre.
    expect(available(combo(piece('a', 1), piece('b', 1)), null)).toBe(1);
    // Lo vendido que todavía no tiene depósito ya bajó del total: nunca más que con el total.
    expect(available(combo(piece('a', 1, { cba: 2, sf: 0 }), piece('b', 5, { cba: 5, sf: 0 })), null)).toBe(1);
  });

  it('un combo de una sola pieza, y un juego con unidades por venta: las unidades salen del mismo depósito', () => {
    const juego: StockSource = { kind: 'COMBO', parts: [{ product: piece('a', 10, { cba: 5, sf: 5 }), quantity: 2 }] };
    // 5 y 5 de a 2: 2 en cada depósito, no 5.
    expect(available(juego, null)).toBe(4);
    const perSale = (p: StockProduct, units: number): StockSource => ({ kind: 'INDIVIDUAL', product: p, units });
    // 42 camisas de a 4, 20 en Córdoba y 22 en Santa Fe: 5 y 5.
    expect(available(perSale(piece('a', 42, { cba: 20, sf: 22 }), 4), null)).toBe(10);
    // 1 y 1 de a 2: ninguno.
    expect(available(perSale(piece('a', 2, { cba: 1, sf: 1 }), 2), null)).toBe(0);
    // Con "Mostrar más de 5" se sigue mostrando 6, como en cualquier producto que se queda corto.
    expect(shownAvailable(perSale({ ...piece('a', 2, { cba: 1, sf: 1 }), showMore: true }, 2), null)).toBe(6);
    // De a una, el total: una unidad siempre está entera en un depósito.
    expect(available(perSale(piece('a', 2, { cba: 1, sf: 1 }), 1), null)).toBe(2);
  });
});

describe.skipIf(!url)('los combos en la base', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  let accountId = '';
  let storeId = '';

  afterAll(async () => {
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE accounts, users, channels CASCADE');
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Cuenta de prueba' } })).id;
    storeId = (await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA', salesSince: new Date('2026-11-01T00:00:00Z') } })).id;
  });

  const since = new Date('2026-11-01T00:00:00Z');
  const individual = async (name: string, cost: number | null, stock: Record<string, number> = {}) => {
    const p = await db.product.create({ data: { accountId, name, brand: 'Marca Uno', partNumber: name, stockSince: since } });
    if (cost !== null) await db.productCost.create({ data: { productId: p.id, key: '', cost } });
    const total = Object.values(stock).reduce((a, b) => a + b, 0);
    await db.productStock.create({ data: { productId: p.id, key: '', quantity: total } });
    return p.id;
  };
  const makeCombo = async (name: string, items: { productId: string; quantity: number }[]) => {
    const c = await db.product.create({ data: { accountId, name, kind: 'COMBO' } });
    await db.$transaction((tx) => setComboItems(tx, { accountId, comboId: c.id, items }));
    return c.id;
  };
  const costsOf = async (productId: string) => costLines(await db.product.findUniqueOrThrow({ where: { id: productId }, select: COST_SELECT }));

  it('el costo de un combo es la suma del de sus piezas por su cantidad, y sigue a las piezas', async () => {
    const a = await individual('Aro A-1', 100);
    const b = await individual('Perno B-1', 30.5);
    const combo = await makeCombo('Kit A-1 + B-1', [
      { productId: a, quantity: 2 },
      { productId: b, quantity: 4 },
    ]);
    expect(await costsOf(combo)).toMatchObject({ combo: true, missing: [], lines: [{ cost: 322 }] });
    // Cambia el costo de una pieza: el del combo cambia solo.
    await setProductCosts(db, { accountId, productId: a, costs: { '': 150 } });
    expect((await costsOf(combo)).lines[0].cost).toBe(422);
    // Al combo no se le carga un costo.
    await expect(setProductCosts(db, { accountId, productId: combo, costs: { '': 999 } })).rejects.toThrow('El costo de un combo no se carga');
    // Si a una pieza le falta, el combo queda sin costo y dice cuál.
    await db.productCost.deleteMany({ where: { productId: b } });
    expect(await costsOf(combo)).toMatchObject({ missing: ['Perno B-1'], lines: [{ cost: null }] });

    // En el paso Precio, el de la publicación del combo.
    await db.productCost.create({ data: { productId: b, key: '', cost: 30.5 } });
    const pub = await db.publication.create({ data: { productId: combo, storeId, externalId: 'MLA1', title: 'Kit', channelStatus: 'ACTIVE' } });
    const [group] = await priceGroups(db, pub.id);
    expect(group).toMatchObject({ cost: 422, unitCost: 422 });
    expect(group.costNote).toContain('la suma del costo de sus piezas');
  });

  it('la cantidad del combo en el canal mira los depósitos de sus piezas', async () => {
    const a = await individual('Aro A-1', 100, { cba: 1 });
    const b = await individual('Perno B-1', 30, { sf: 1 });
    const cba = await db.branch.create({ data: { accountId, name: 'Córdoba', position: 0 } });
    const sf = await db.branch.create({ data: { accountId, name: 'Santa Fe', position: 1 } });
    await db.branchStock.createMany({
      data: [
        { productId: a, key: '', branchId: cba.id, quantity: 1 },
        { productId: b, key: '', branchId: sf.id, quantity: 1 },
      ],
    });
    const combo = await makeCombo('Kit A-1 + B-1', [
      { productId: a, quantity: 1 },
      { productId: b, quantity: 1 },
    ]);
    const pub = await db.publication.create({ data: { productId: combo, storeId, externalId: 'MLA1', title: 'Kit', channelStatus: 'ACTIVE' } });
    await db.channelCopy.create({ data: { publicationId: pub.id, readAt: new Date(), status: 'ACTIVE', quantity: 1 } });
    const plan = async () => planFor(await db.publication.findUniqueOrThrow({ where: { id: pub.id }, select: PLAN_SELECT }));
    // Una pieza en cada depósito: no se arma ninguno, aunque el total alcance.
    expect(await plan()).toMatchObject({ managed: true, lines: [{ quantity: 0 }], pending: true });
    // Llega el perno a Córdoba: uno.
    await db.branchStock.create({ data: { productId: b, key: '', branchId: cba.id, quantity: 1 } });
    await db.productStock.update({ where: { productId_key: { productId: b, key: '' } }, data: { quantity: 2 } });
    expect(await plan()).toMatchObject({ lines: [{ quantity: 1 }], pending: false });
  });

  it('un combo de una sola pieza lleva las compatibilidades, la ficha técnica y la investigación de su pieza; uno de varias, no', async () => {
    const a = await individual('Aro A-1', 100);
    const b = await individual('Perno B-1', 30);
    await db.product.update({ where: { id: a }, data: { specs: [{ name: 'Material', value: 'Acero' }] } });
    await db.compatibility.create({ data: { productId: a, vehicleBrand: 'Marca', model: 'Modelo Uno', engine: '1.6', position: 0 } });
    await db.productResearch.create({ data: { productId: a, manufacturerText: 'Fabricado por Marca Uno.' } });
    const juego = await makeCombo('Juego de 4 A-1', [{ productId: a, quantity: 2 }]);
    const kit = await makeCombo('Kit A-1 + B-1', [
      { productId: a, quantity: 1 },
      { productId: b, quantity: 1 },
    ]);
    const ficha = async (id: string) => {
      const p = await db.product.findUniqueOrThrow({ where: { id }, select: { specs: true, compatibilities: { orderBy: { position: 'asc' }, select: { model: true } }, research: { select: { manufacturerText: true, storeKnowledge: true } } } });
      return { specs: p.specs, models: p.compatibilities.map((c) => c.model), research: p.research };
    };
    expect(await ficha(juego)).toEqual({ specs: [{ name: 'Material', value: 'Acero' }], models: ['Modelo Uno'], research: { manufacturerText: 'Fabricado por Marca Uno.', storeKnowledge: null } });
    expect(await ficha(kit)).toEqual({ specs: [], models: [], research: null });

    // Cambia la pieza: el combo de una pieza la sigue.
    await db.$transaction((tx) => updateResearch(tx, { productId: a, userId: null, data: { storeKnowledge: 'Se vende por boca.' } }));
    await db.$transaction((tx) =>
      updateProductInfo(tx, {
        accountId,
        productId: a,
        data: { productType: null, brand: 'Marca Uno', partNumber: 'Aro A-1', line: null, origin: null, variants: [], compatibilities: [{ vehicleBrand: 'Marca', model: 'Modelo Dos', engine: '2.0', displacement: null, fuel: null, power: null, excludedVersions: null, yearFrom: null, yearTo: null, note: null }] },
      } as unknown as Parameters<typeof updateProductInfo>[1]),
    );
    expect(await ficha(juego)).toMatchObject({ models: ['Modelo Dos'], research: { manufacturerText: 'Fabricado por Marca Uno.', storeKnowledge: 'Se vende por boca.' } });
    expect((await ficha(kit)).models).toEqual([]);
    // Lo propio del combo no se toca.
    expect((await db.product.findUniqueOrThrow({ where: { id: juego } })).name).toBe('Juego de 4 A-1');
    // Si pasa a tener dos piezas, deja de seguirla: su ficha queda como estaba.
    await db.$transaction((tx) => setComboItems(tx, { accountId, comboId: juego, items: [{ productId: a, quantity: 2 }, { productId: b, quantity: 1 }] }));
    await db.$transaction((tx) => updateResearch(tx, { productId: a, userId: null, data: { storeKnowledge: 'Otra cosa.' } }));
    expect((await ficha(juego)).research?.storeKnowledge).toBe('Se vende por boca.');
    expect(setProductKind).toBeTypeOf('function');
  });

  it('desde Registro de productos se crea un combo con sus piezas, y toma sus medidas', async () => {
    const variants = [
      { sku: 'AR-1-00', measure: 'STD' },
      { sku: 'AR-1-50', measure: '0,50' },
    ];
    const a = await db.product.create({ data: { accountId, name: 'Aros AR-1', partNumber: 'AR-1', brand: 'Marca Uno', variants: { create: variants.map((v, position) => ({ ...v, position })) } } });
    const b = await individual('Perno B-1', 30);
    await db.product.create({ data: { accountId, name: 'Combo viejo AR-1', kind: 'COMBO' } });
    // Para armarlo se buscan solo los individuales.
    expect((await searchShootPieces(db, accountId, 'AR-1')).map((p) => [p.name, p.measures])).toEqual([['Aros AR-1', ['STD', '0,50']]]);

    const id = await createShootProduct(db, { accountId, input: { name: 'Juego de 4 AR-1', partNumber: '', brand: '', productType: '', measures: [{ measure: '', sku: '' }], pieces: [{ productId: a.id, quantity: 2 }, { productId: b, quantity: 1 }] } });
    const combo = await db.product.findUniqueOrThrow({ where: { id }, select: { kind: true, variants: { orderBy: { position: 'asc' }, select: { measure: true } }, comboItems: { orderBy: { position: 'asc' }, select: { productId: true, quantity: true } } } });
    expect(combo).toEqual({
      kind: 'COMBO',
      // Las medidas de la pieza que tiene varias; la de una sola vale para todas.
      variants: [{ measure: 'STD' }, { measure: '0,50' }],
      comboItems: [
        { productId: a.id, quantity: 2 },
        { productId: b, quantity: 1 },
      ],
    });
    // Sin piezas, un individual como siempre.
    const plain = await createShootProduct(db, { accountId, input: { name: 'Suelto', partNumber: 'S-1', brand: '', productType: '', measures: [] } });
    expect((await db.product.findUniqueOrThrow({ where: { id: plain } })).kind).toBe('INDIVIDUAL');
    // Un combo no puede llevar otro combo.
    await expect(createShootProduct(db, { accountId, input: { name: 'Mal', partNumber: '', brand: '', productType: '', measures: [], pieces: [{ productId: id, quantity: 1 }] } })).rejects.toThrow('un combo se arma solo con productos individuales');
  });
});
