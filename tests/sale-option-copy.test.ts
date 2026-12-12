import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';

// Igualar las opciones de venta con la buena y crear las formas de cobro que
// faltan. El canal está simulado. Datos inventados.

const url = process.env.TEST_DATABASE_URL;

const created: { channelProductId: string; categoryId: string; plan: number; price: number; description: string | null }[] = [];
const installments: [string, number][] = [];
const locked = new Set<string>();
let nextCode = 900;
let joinAs = 'UP-1';
// La forma de cobro con que el canal dejó la publicación nueva, si se leyó.
let readPlan: number | null = null;
// Los datos de catálogo con que el canal dejó la publicación nueva. Null: todos los que tiene la app.
let readAttributes: { name: string; value: string }[] | null = null;
// Lo que se mandó de nuevo, y si el canal lo toma.
const resent: { id: string; attributes: unknown }[] = [];
let channelTakes = true;

vi.mock('@/lib/connections', () => ({ withAccessToken: async (_db: unknown, _store: string, run: (t: string, u: string) => unknown) => run('llave', '7') }));
vi.mock('@/channels/publish', async (orig) => {
  const real = await orig<typeof import('@/channels/publish')>();
  return {
    ...real,
    getChannelPublisher: () => ({
      addOption: async (_t: string, _seller: string, o: { channelProductId: string; categoryId: string; plan: number; price: number; description: string | null }) => {
        created.push({ channelProductId: o.channelProductId, categoryId: o.categoryId, plan: o.plan, price: o.price, description: o.description });
        return { externalId: `MLA${nextCode++}`, url: 'https://canal/nueva', pictureIds: null, warnings: [] };
      },
      setInstallments: async (_t: string, id: string, plan: number) => {
        installments.push([id, plan]);
      },
    }),
  };
});
vi.mock('@/lib/channel-push', () => ({
  isTitleLocked: async (_db: unknown, _a: string, id: string) => locked.has(id),
  pushDrafts: async (db: PrismaClient, args: { publicationId: string; fields: string[]; force?: string[] }) => {
    const p = await db.publication.findUniqueOrThrow({ where: { id: args.publicationId }, select: { attributes: true } });
    resent.push({ id: args.publicationId, attributes: p.attributes });
    if (channelTakes) await db.channelCopy.update({ where: { publicationId: args.publicationId }, data: { attributes: p.attributes as object } });
    return { sent: ['attributes'], rejected: [], confirmed: true, campaigns: [] };
  },
}));
vi.mock('@/lib/channel-sync', () => ({
  readOne: async (db: PrismaClient, args: { publicationId: string }) => {
    const p = await db.publication.findUniqueOrThrow({ where: { id: args.publicationId }, select: { attributes: true } });
    const attributes = (readAttributes ?? p.attributes ?? []) as object;
    await db.channelCopy.upsert({
      where: { publicationId: args.publicationId },
      create: { publicationId: args.publicationId, readAt: new Date(), status: 'ACTIVE', channelProductId: joinAs, installments: readPlan, attributes },
      update: { channelProductId: joinAs, installments: readPlan, attributes },
    });
    // Como la lectura de verdad: lo que el canal no devuelve y no es del formulario sale de la app.
    if (readAttributes) await db.publication.update({ where: { id: args.publicationId }, data: { attributes: readAttributes } });
    return [];
  },
}));

const { normalizeSaleOptions, createSaleOption, SaleOptionCopyError } = await import('@/lib/sale-option-copy');

describe.skipIf(!url)('igualar y crear opciones de venta', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  let accountId = '';
  let storeId = '';
  let productId = '';

  afterAll(async () => {
    await db.$disconnect();
  });

  beforeEach(async () => {
    created.length = 0;
    installments.length = 0;
    locked.clear();
    joinAs = 'UP-1';
    readPlan = null;
    nextCode = 900;
    readAttributes = null;
    resent.length = 0;
    channelTakes = true;
    await db.$executeRawUnsafe('TRUNCATE listing_families, channel_copies, channel_sync_changes, price_decisions, pipeline_movements, publications, products, stores, channels, accounts, users CASCADE');
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Cuenta de prueba' } })).id;
    storeId = (await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA' } })).id;
    productId = (await db.product.create({ data: { accountId, name: 'Subconjunto SP-1', variants: { create: [{ sku: 'SP-1-00', measure: 'STD', position: 0 }] } } })).id;
  });

  const listing = async (code: string, plan: number, extra: Record<string, unknown> = {}, copy: Record<string, unknown> = {}) => {
    const p = await db.publication.create({ data: { productId, storeId, externalId: code, title: `Subconjunto ${code}`, installments: plan, ...extra } });
    await db.channelCopy.create({ data: { publicationId: p.id, readAt: new Date(), status: 'ACTIVE', installments: plan, channelProductId: 'UP-1', photoIds: ['F1', 'F2'], quantity: 4, categoryId: 'CAT-1', ...copy } });
    return p;
  };

  const good = (extra: Record<string, unknown> = {}) =>
    listing('MLA1', 0, {
      pipelineStatus: 'IN_PIPELINE',
      pipelineStep: 'QA',
      title: 'Subconjunto Persan SP-1 STD',
      description: 'La descripción buena.',
      attributes: [{ name: 'Marca', value: 'Persan' }],
      faq: '<p>Preguntas</p>',
      answerRules: '<p>Reglas</p>',
      warranty: { type: 'factory', amount: 15, unit: 'days' },
      ...extra,
    });

  it('copia de la buena a las otras opciones, sin tocar las finalizadas ni el título bloqueado, y dice qué formas faltan', async () => {
    const main = await good();
    const low = await listing('MLA2', 1, { mainOptionId: main.id, description: 'Vieja' });
    const closed = await listing('MLA3', 3, { mainOptionId: main.id }, { status: 'CLOSED' });
    const sold = await listing('MLA4', 6, { mainOptionId: main.id });
    locked.add(sold.id);

    const dry = await normalizeSaleOptions(db, { accountId, publicationId: low.id, apply: false, userId: null });
    expect(dry).toHaveLength(1);
    expect(dry[0]).toMatchObject({ main: 'MLA1', source: 'MLA1', missing: ['3 cuotas', '9 cuotas', '12 cuotas'] });
    const byCode = Object.fromEntries(dry[0].targets.map((t) => [t.externalId, t]));
    expect(byCode.MLA2.changes).toEqual(expect.arrayContaining(['título', 'descripción', 'datos de catálogo', 'preguntas frecuentes', 'reglas del bot', 'garantía']));
    expect(byCode.MLA3.untouched).toContain('finalizada');
    expect(byCode.MLA4.changes).not.toContain('título');
    expect(byCode.MLA4.skipped[0]).toContain('bloqueado');
    // Solo mostrar no cambia nada.
    expect((await db.publication.findUniqueOrThrow({ where: { id: low.id } })).description).toBe('Vieja');

    const copied: string[] = [];
    await normalizeSaleOptions(db, {
      accountId,
      publicationId: main.id,
      apply: true,
      userId: null,
      copyMedia: async (_from, to) => {
        copied.push(to);
        return { fotos: 2 };
      },
    });
    const after = await db.publication.findUniqueOrThrow({ where: { id: low.id } });
    expect(after).toMatchObject({ title: 'Subconjunto Persan SP-1 STD', description: 'La descripción buena.', faq: '<p>Preguntas</p>', answerRules: '<p>Reglas</p>', installments: 1 });
    expect(after.attributes).toEqual([{ name: 'Marca', value: 'Persan' }]);
    expect((await db.publication.findUniqueOrThrow({ where: { id: sold.id } })).title).toBe('Subconjunto MLA4');
    expect((await db.publication.findUniqueOrThrow({ where: { id: closed.id } })).description).toBeNull();
    expect(copied.sort()).toEqual([low.id, sold.id].sort());
  });

  it('al igualar no compara ni copia los datos que maneja el canal solo, y dice qué datos de catálogo cambian', async () => {
    const main = await good({
      attributes: [
        { name: 'Marca', value: 'Valeo' },
        { name: 'Cantidad de estrías', value: '24' },
        { name: 'syi pymes id', value: '111' },
        { name: 'Título de catálogo', value: 'Kit de la buena' },
        { name: 'Tiene compatibilidades', value: 'Sí' },
      ],
    });
    // Igual a la buena salvo lo que pone el canal solo, que es de cada publicación.
    const equal = await listing('MLA2', 1, {
      mainOptionId: main.id,
      title: 'Subconjunto Persan SP-1 STD',
      description: 'La descripción buena.',
      faq: '<p>Preguntas</p>',
      answerRules: '<p>Reglas</p>',
      warranty: { type: 'factory', amount: 15, unit: 'days' },
      attributes: [
        { name: 'Cantidad de estrías', value: '24' },
        { name: 'Marca', value: 'Valeo' },
        { name: 'syi pymes id', value: '222' },
        { name: 'Orígen del dato del paquete de fábrica', value: 'ML' },
      ],
    });
    // Esta sí tiene otro valor en un campo de la tienda y le falta otro.
    const other = await listing('MLA3', 3, { mainOptionId: main.id, attributes: [{ name: 'Marca', value: 'LuK' }, { name: 'syi pymes id', value: '333' }] });
    const dry = await normalizeSaleOptions(db, { accountId, publicationId: main.id, apply: false, userId: null });
    const byCode = Object.fromEntries(dry[0].targets.map((t) => [t.externalId, t]));
    expect(byCode.MLA2.changes).toEqual([]);
    expect(byCode.MLA2.catalog).toBeUndefined();
    expect(byCode.MLA3.changes).toContain('datos de catálogo');
    expect(byCode.MLA3.catalog).toEqual([
      { field: 'Marca', source: 'Valeo', option: 'LuK' },
      { field: 'Cantidad de estrías', source: '24', option: null },
    ]);
    // Al aplicar, la opción queda con los datos de la buena y conserva su propio id interno, no el de la buena.
    await normalizeSaleOptions(db, { accountId, publicationId: main.id, apply: true, userId: null });
    expect((await db.publication.findUniqueOrThrow({ where: { id: other.id } })).attributes).toEqual([
      { name: 'Marca', value: 'Valeo' },
      { name: 'Cantidad de estrías', value: '24' },
      { name: 'syi pymes id', value: '333' },
    ]);
    expect((await db.publication.findUniqueOrThrow({ where: { id: equal.id } })).attributes).toEqual([
      { name: 'Cantidad de estrías', value: '24' },
      { name: 'Marca', value: 'Valeo' },
      { name: 'syi pymes id', value: '222' },
      { name: 'Orígen del dato del paquete de fábrica', value: 'ML' },
    ]);
  });

  it('al crear, los datos de catálogo de la buena que el canal no le puso a la opción se mandan de nuevo y se avisa cuáles', async () => {
    const all = [
      { name: 'Marca', value: 'Valeo' },
      { name: 'Cantidad de estrías', value: '24' },
      { name: 'Cantidad de dientes', value: '24' },
    ];
    const main = await good({ attributes: all });
    // El canal crea la opción sin los dos que están fuera del formulario de la categoría.
    readAttributes = [{ name: 'Marca', value: 'Valeo' }];
    const r = await createSaleOption(db, { accountId, publicationId: main.id, plan: 3, price: 500_000, userId: null });
    expect(r.catalogResent).toEqual({ names: ['Cantidad de estrías', 'Cantidad de dientes'], still: [] });
    expect(r.warnings).toEqual(['Mercado Libre creó la opción sin estos datos de catálogo de la buena: Cantidad de estrías, Cantidad de dientes. Se mandaron de nuevo y quedaron.']);
    // Se mandó la lista entera de la buena, y quedó en la app y en el canal de la opción nueva.
    expect(resent).toEqual([{ id: r.id, attributes: all }]);
    const made = await db.publication.findUniqueOrThrow({ where: { id: r.id }, include: { channelCopy: true } });
    expect(made.attributes).toEqual(all);
    expect(made.channelCopy?.attributes).toEqual(all);

    // Si el canal no los toma, quedan cargados en la app y el aviso dice cuáles siguen sin estar.
    channelTakes = false;
    resent.length = 0;
    const six = await createSaleOption(db, { accountId, publicationId: main.id, plan: 6, price: 600_000, userId: null });
    expect(six.catalogResent).toEqual({ names: ['Cantidad de estrías', 'Cantidad de dientes'], still: ['Cantidad de estrías', 'Cantidad de dientes'] });
    expect(six.warnings.join(' ')).toContain('siguen sin estar');
    expect((await db.publication.findUniqueOrThrow({ where: { id: six.id } })).attributes).toEqual(all);

    // Cuando el canal la crea con todo, no se manda nada ni se avisa.
    readAttributes = null;
    resent.length = 0;
    const nine = await createSaleOption(db, { accountId, publicationId: main.id, plan: 9, price: 700_000, userId: null });
    expect(nine.catalogResent).toBeUndefined();
    expect(nine.warnings).toEqual([]);
    expect(resent).toEqual([]);
  });

  it('crea la forma de cobro que falta copiada de la buena, unida a la medida', async () => {
    const main = await good();
    await listing('MLA2', 1, { mainOptionId: main.id });

    const r = await createSaleOption(db, { accountId, publicationId: main.id, plan: 3, price: 500_000, userId: null });
    expect(r).toMatchObject({ externalId: 'MLA900', plan: '3 cuotas', price: 500_000, joined: true, warnings: [] });
    // Se suma al producto del canal de la buena, con lo que es de la opción.
    expect(created[0]).toEqual({ channelProductId: 'UP-1', categoryId: 'CAT-1', plan: 3, price: 500_000, description: 'La descripción buena.' });
    expect(installments).toEqual([['MLA900', 3]]);
    const row = await db.publication.findUniqueOrThrow({ where: { id: r.id } });
    expect(row).toMatchObject({ mainOptionId: main.id, installments: 3, description: 'La descripción buena.', faq: '<p>Preguntas</p>' });

    // La que ya tiene no se vuelve a crear.
    await expect(createSaleOption(db, { accountId, publicationId: main.id, plan: 1, price: 1, userId: null })).rejects.toThrow('ya tiene cuota promocionada');
    // Si el canal la deja como producto aparte, avisa.
    joinAs = 'UP-OTRO';
    const apart = await createSaleOption(db, { accountId, publicationId: main.id, plan: 6, price: 600_000, userId: null });
    expect(apart.joined).toBe(false);
    expect(apart.warnings[0]).toContain('no la juntó');
  });

  it('la forma de cobro que devuelve es la que tiene ese código en el canal, no la que se pidió', async () => {
    const main = await good();
    // Leída del canal y es la pedida: confirmada.
    readPlan = 9;
    const nine = await createSaleOption(db, { accountId, publicationId: main.id, plan: 9, price: 700_000, userId: null });
    expect(nine).toMatchObject({ plan: '9 cuotas', asked: '9 cuotas', planConfirmed: true, warnings: [] });
    // Se pidió 12 y ese código quedó en el canal con 3: lo dice y la app guarda la del canal.
    readPlan = 3;
    const crossed = await createSaleOption(db, { accountId, publicationId: main.id, plan: 12, price: 800_000, userId: null });
    expect(crossed).toMatchObject({ plan: '3 cuotas', asked: '12 cuotas', planConfirmed: false });
    expect(crossed.warnings[0]).toContain(`Se pidió 12 cuotas y ${crossed.externalId} quedó en Mercado Libre con 3 cuotas`);
    expect((await db.publication.findUniqueOrThrow({ where: { id: crossed.id } })).installments).toBe(3);
  });

  it('sin una buena en el pipeline, pide cuál es', async () => {
    const main = await listing('MLA1', 0);
    await expect(normalizeSaleOptions(db, { accountId, publicationId: main.id, apply: false, userId: null })).rejects.toBeInstanceOf(SaleOptionCopyError);
    const r = await normalizeSaleOptions(db, { accountId, publicationId: main.id, sourceId: main.id, apply: false, userId: null });
    expect(r[0].source).toBe('MLA1');
  });
});
