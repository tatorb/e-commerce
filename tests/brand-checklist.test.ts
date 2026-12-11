import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { variantKey } from '@/domain/media';
import { checklistRow, warrantyCheck, type ChecklistFacts } from '@/domain/brand-checklist';

// El checklist de una marca: qué tiene hecho cada medida publicada. Datos inventados.

const url = process.env.TEST_DATABASE_URL;

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://sin-base@localhost/sin-base';
});

const { brandChecklist } = await import('@/lib/brand-checklist');
const { channelLacksVehicles, compatibilityGaps, gapText } = await import('@/lib/compatibility-gap');
const { completePipeline } = await import('@/domain/pipeline');
const { addToPipeline, jumpToStep } = await import('@/domain/pipeline');

const done: ChecklistFacts = {
  active: true,
  livePlans: [0, 1, 3, 6, 9, 12],
  info: true,
  title: true,
  compatibilities: true,
  description: true,
  qa: true,
  price: true,
  promotions: true,
  media: true,
  photos: 7,
  minPhotos: 4,
  textImages: 1,
  clip: true,
  appWarranty: { type: 'factory', amount: 15, unit: 'days' },
  channelWarranty: { type: 'factory', amount: 15, unit: 'days' },
  corrected: true,
};

describe('el checklist, sin la base', () => {
  it('completa solo si todo está en ok; lo que no aplica no la frena', () => {
    expect(checklistRow(done)).toMatchObject({ completa: 'ok', formas_de_pago: 'ok', formas_de_pago_n: '6/6', fotos: 'ok', fotos_n: 7, garantia: 'ok' });
    expect(checklistRow({ ...done, compatibilities: null })).toMatchObject({ compatibilidades: 'no_aplica', completa: 'ok' });
    expect(checklistRow({ ...done, livePlans: [0, 1, 3, 3, null] })).toMatchObject({ formas_de_pago: 'falta', formas_de_pago_n: '3/6', completa: 'falta' });
    expect(checklistRow({ ...done, photos: 3 })).toMatchObject({ fotos: 'falta', fotos_n: 3, completa: 'falta' });
    expect(checklistRow({ ...done, textImages: 0, clip: false })).toMatchObject({ imagenes_con_texto: 'falta', imagenes_con_texto_n: 0, videos: 'falta' });
    expect(checklistRow({ ...done, price: false, description: false })).toMatchObject({ precio: 'falta', descripcion: 'falta', completa: 'falta' });
    expect(checklistRow({ ...done, active: false, corrected: false })).toMatchObject({ publicada: 'falta', corregida: 'falta' });
  });

  it('la garantía: definida a propósito en la publicación, y la misma en el canal', () => {
    const none = { type: 'none', amount: null, unit: null } as const;
    const factory = { type: 'factory', amount: 15, unit: 'days' } as const;
    // "Sin garantía" elegida a propósito y en el canal: ok.
    expect(warrantyCheck(none, none)).toBe('ok');
    expect(warrantyCheck(factory, factory)).toBe('ok');
    expect(warrantyCheck({ type: 'factory', amount: 1, unit: 'years' }, { type: 'factory', amount: 12, unit: 'months' })).toBe('ok');
    // El canal tiene otra.
    expect(warrantyCheck(factory, none)).toBe('falta');
    expect(warrantyCheck(none, factory)).toBe('falta');
    expect(warrantyCheck(factory, { type: 'seller', amount: 15, unit: 'days' })).toBe('falta');
    // Nadie la eligió: la publicación sigue a la del canal, tenga lo que tenga.
    expect(warrantyCheck(null, none)).toBe('falta');
    expect(warrantyCheck(null, factory)).toBe('falta');
    expect(warrantyCheck(factory, null)).toBe('falta');
  });
});

describe('cuando el canal no tiene los vehículos de la ficha', () => {
  const line = (motivo: string, estado = 'a revisar') => ({ linea: 'x', estado, motivo, grupos: 0, ejemplos: [] });
  it('todas las líneas a revisar porque la marca o el modelo no están en el catálogo: no hay nada que subir', () => {
    expect(channelLacksVehicles({ lines: [line('El modelo 710 no está en el catálogo de Mercedes-Benz del canal.'), line('El modelo 1215 no está en el catálogo de Mercedes-Benz del canal.'), line('Falta el modelo: sin modelo no se sabe con qué vehículos es.')] })).toBe(true);
    expect(channelLacksVehicles({ lines: [line('La marca Perkins no está en el catálogo de vehículos del canal.')] })).toBe(true);
  });
  it('si alguna línea se pudo traducir, o queda a revisar por otra cosa, sigue como siempre', () => {
    expect(channelLacksVehicles({ lines: [line('El modelo 710 no está en el catálogo de Mercedes-Benz del canal.'), { linea: 'y', estado: 'traducida', grupos: 2, ejemplos: [] }] })).toBe(false);
    expect(channelLacksVehicles({ lines: [line('El modelo 710 no está en el catálogo de Mercedes-Benz del canal.'), line('Sin años, y el modelo tiene versiones de otro motor.')] })).toBe(false);
    // Solo le faltan datos a la ficha: eso se corrige en la ficha, no es del canal.
    expect(channelLacksVehicles({ lines: [line('Falta el modelo: sin modelo no se sabe con qué vehículos es.')] })).toBe(false);
    // Sin auditoría no se sabe.
    expect(channelLacksVehicles(null)).toBe(false);
    expect(channelLacksVehicles({ lines: [] })).toBe(false);
  });
});

describe.skipIf(!url)('el checklist en la base', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  let accountId = '';
  let storeId = '';
  const userId = 'u1';

  afterAll(async () => {
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE accounts, users, channels CASCADE');
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Cuenta de prueba' } })).id;
    storeId = (await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA' } })).id;
    await db.user.create({ data: { id: userId, name: 'Persona', email: 'persona@example.com' } });
    await db.standardRule.create({ data: { accountId, channelId: channel.id, name: 'Mínimo 4 fotos', check: 'min_photos', params: { min: 4 } } });
  });

  it('si el canal no tiene los vehículos de la ficha, compatibilidades no aplica: no cuenta como falta ni frena el paso Publicación', async () => {
    const p = await db.product.create({ data: { accountId, name: 'Subconjunto KS-1', brand: 'Marca Uno', compatibilities: { create: [{ vehicleBrand: 'Marca Pesada', model: '710', position: 0 }] } } });
    const pub = await db.publication.create({ data: { productId: p.id, storeId, externalId: 'MLA70', title: 'Subconjunto', channelStatus: 'ACTIVE', pipelineStatus: 'IN_PIPELINE', pipelineStep: 'PUBLISH' } });
    await db.channelCopy.create({ data: { publicationId: pub.id, readAt: new Date(), status: 'ACTIVE' } });
    await db.pipelineMovement.create({ data: { publicationId: pub.id, step: 'PUBLISH' } });
    const audit = (lines: object[]) => db.publicationCompatibility.upsert({ where: { publicationId: pub.id }, create: { publicationId: pub.id, readAt: new Date(), vehicles: { listing: [], product: [] }, review: 0, audit: { lines } }, update: { audit: { lines } } });
    // Una línea que se puede traducir y no está cargada: falta, y frena.
    await audit([{ linea: 'Marca Pesada 710', estado: 'traducida', grupos: 1, ejemplos: [] }]);
    expect((await brandChecklist(db, { accountId, brand: 'Marca Uno' }))[0]).toMatchObject({ compatibilityNote: null, row: { compatibilidades: 'falta' } });
    await expect(db.$transaction((tx) => completePipeline(tx, { publicationId: pub.id, expected: 'PUBLISH', userId }))).rejects.toThrow('faltan las compatibilidades');
    // El canal no tiene el modelo: no aplica, con su motivo.
    await audit([{ linea: 'Marca Pesada 710', estado: 'a revisar', motivo: 'El modelo 710 no está en el catálogo de Marca Pesada del canal.', grupos: 0, ejemplos: [] }]);
    expect((await brandChecklist(db, { accountId, brand: 'Marca Uno' }))[0]).toMatchObject({ compatibilityNote: 'el canal no tiene estos vehículos', row: { compatibilidades: 'no_aplica' } });
    const [gap] = await compatibilityGaps(db, { accountId, publicationIds: [pub.id] });
    expect(gap.unavailable).toBe(true);
    expect(gapText(gap, 'Mercado Libre')).toContain('No aplica: el canal no tiene estos vehículos.');
    expect(gapText(gap, 'Mercado Libre')).not.toContain('push_compatibilities');
    expect(await compatibilityGaps(db, { accountId, publicationIds: [pub.id], includeUnavailable: false })).toEqual([]);
    // Y se puede terminar el paso Publicación.
    await db.$transaction((tx) => completePipeline(tx, { publicationId: pub.id, expected: 'PUBLISH', userId }));
    expect((await db.publication.findUniqueOrThrow({ where: { id: pub.id } })).pipelineStatus).toBe('CORRECTED');
  });

  it('una fila por producto y medida, con sus formas de pago; un paso salteado con su resultado guardado es ok, y sin él, falta', async () => {
    const variants = [
      { sku: 'AR-1-00', measure: 'STD' },
      { sku: 'AR-1-50', measure: '0,50' },
    ];
    const p = await db.product.create({ data: { accountId, name: 'Aros AR-1', brand: 'Marca Uno', variants: { create: variants.map((v, position) => ({ ...v, position })) } } });
    await db.product.create({ data: { accountId, name: 'De otra marca', brand: 'Otra' } });
    const text = 'Juego de aros para el motor uno.';
    const pub = async (externalId: string, v: (typeof variants)[number], plan: number, mainOptionId: string | null, status: 'ACTIVE' | 'PAUSED' | 'CLOSED' = 'ACTIVE') => {
      const row = await db.publication.create({
        data: { productId: p.id, storeId, externalId, title: 'Aros Motor Uno', description: text, installments: plan, mainOptionId, channelStatus: status, variantKey: variantKey(v) },
      });
      await db.channelCopy.create({
        data: { publicationId: row.id, readAt: new Date(), status, installments: plan, title: `Aros Motor Uno ${v.measure}`, description: `${text}\n`, photoIds: ['a', 'b', 'c', 'd', 'e'], warranty: { type: 'none' }, details: { skus: [v.sku] } },
      });
      return row.id;
    };
    // STD: las 6 formas de pago. 0,50: 3 activas, una pausada y una finalizada, que no cuentan.
    const std = await pub('MLA10', variants[0], 0, null);
    for (const [i, plan] of [1, 3, 6, 9, 12].entries()) await pub(`MLA1${i + 1}`, variants[0], plan, std);
    const half = await pub('MLA20', variants[1], 0, null);
    await pub('MLA21', variants[1], 3, half);
    await pub('MLA22', variants[1], 6, half);
    await pub('MLA23', variants[1], 9, half, 'PAUSED');
    await pub('MLA24', variants[1], 12, half, 'CLOSED');

    // La STD entra al pipeline y salta de Información a Promociones: Descripción y Precio quedan salteados.
    const t0 = new Date('2026-11-30T12:00:00Z');
    await db.$transaction((tx) => addToPipeline(tx, { accountId, publicationIds: [std], userId, now: t0 }));
    await db.$transaction((tx) => jumpToStep(tx, { publicationId: std, expected: 'INFO', to: 'PROMOTIONS', userId, now: new Date('2026-11-30T13:00:00Z') }));
    // La descripción se guardó y se subió después de entrar; el precio no se guardó.
    await db.channelSyncChange.create({ data: { publicationId: std, field: 'description', kind: 'SENT', createdAt: new Date('2026-12-01T10:00:00Z') } });
    await db.publication.update({ where: { id: std }, data: { faq: '<p>¿Sirve?</p>', pipelineStatus: 'CORRECTED', warranty: { type: 'none' } } });
    await db.titleApproval.create({ data: { publicationId: std, outcome: 'WRITTEN', title: 'Aros Motor Uno' } });

    const lines = await brandChecklist(db, { accountId, brand: 'marca uno' });
    expect(lines.map((l) => [l.product, l.measure, l.main.externalId, l.row.formas_de_pago_n])).toEqual([
      ['Aros AR-1', '0,50', 'MLA20', '3/6'],
      ['Aros AR-1', 'STD', 'MLA10', '6/6'],
    ]);
    const row = lines[1];
    expect(row.skipped).toEqual(['TITLE', 'COMPATIBILITIES', 'DESCRIPTION', 'QA', 'PRICE']);
    expect(row.row).toMatchObject({
      publicada: 'ok',
      formas_de_pago: 'ok',
      // Salteados, pero con su resultado guardado.
      titulo: 'ok',
      descripcion: 'ok',
      preguntas_y_respuestas: 'ok',
      // Salteado y sin resultado.
      precio: 'falta',
      compatibilidades: 'no_aplica',
      // Sin la investigación del fabricante.
      informacion: 'falta',
      promociones: 'falta',
      fotos: 'ok',
      fotos_n: 5,
      imagenes_con_texto: 'falta',
      videos: 'falta',
      // "Sin garantía" elegida a propósito, y el canal también.
      garantia: 'ok',
      corregida: 'ok',
      completa: 'falta',
    });
    expect(row.channelWarranty).toEqual({ type: 'none', amount: null, unit: null });
    expect(row.appWarranty).toEqual({ type: 'none', amount: null, unit: null });
    // Con la investigación del fabricante y los datos de catálogo iguales a los del canal, Información queda ok; la competencia sola no alcanza.
    await db.competitorListing.create({ data: { productId: p.id, title: 'Otro', position: 0 } });
    expect((await brandChecklist(db, { accountId, brand: 'Marca Uno' }))[1].row.informacion).toBe('falta');
    await db.productResearch.create({ data: { productId: p.id, manufacturerText: 'Fabricado por Marca Uno.' } });
    expect((await brandChecklist(db, { accountId, brand: 'Marca Uno' }))[1].row.informacion).toBe('ok');
    // Un dato de catálogo de la app distinto del canal: vuelve a faltar.
    await db.publication.update({ where: { id: std }, data: { attributes: [{ name: 'Material', value: 'Acero' }] } });
    expect((await brandChecklist(db, { accountId, brand: 'Marca Uno' }))[1].row.informacion).toBe('falta');
    // La 0,50 nunca entró al pipeline: su descripción es igual a la del canal, pero no se guardó en el pipeline.
    // Y nadie le eligió la garantía: sigue a la del canal.
    expect(lines[0].row).toMatchObject({ formas_de_pago: 'falta', descripcion: 'falta', titulo: 'falta', corregida: 'falta', garantia: 'falta' });
    expect(lines[0].appWarranty).toBeNull();
    // Por tipo de producto que no existe: nada.
    expect(await brandChecklist(db, { accountId, productType: 'Bielas' })).toEqual([]);

    // El título se aprueba una vez para la familia: con las dos medidas en la misma familia, la 0,50 toma el de la STD,
    // aunque el título del canal de cada una lleve su medida.
    await db.listingFamily.create({ data: { storeId, productId: p.id, leadId: std, members: { connect: [{ id: std }, { id: half }] } } });
    const half1 = (await brandChecklist(db, { accountId, brand: 'Marca Uno' }))[0];
    expect(half1.row).toMatchObject({ titulo: 'ok', descripcion: 'falta', multimedia: 'falta' });
    // Creada en el canal desde la app: la descripción y la galería se mandaron al crearla.
    await db.channelSyncChange.create({ data: { publicationId: half, field: 'publication', kind: 'CREATED' } });
    expect((await brandChecklist(db, { accountId, brand: 'Marca Uno' }))[0].row).toMatchObject({ titulo: 'ok', descripcion: 'ok', multimedia: 'ok' });
    // Si la descripción de la app ya no es la del canal, vuelve a faltar aunque la haya creado la app.
    await db.publication.update({ where: { id: half }, data: { description: 'Otra descripción.' } });
    expect((await brandChecklist(db, { accountId, brand: 'Marca Uno' }))[0].row.descripcion).toBe('falta');

    // Sin marca ni tipo: toda la cuenta. Y "Sin marca" trae los que no tienen marca en la ficha.
    const none = await db.product.create({ data: { accountId, name: 'Sin marca en la ficha' } });
    const loose = await db.publication.create({ data: { productId: none.id, storeId, externalId: 'MLA90', title: 'Suelto', channelStatus: 'ACTIVE' } });
    await db.channelCopy.create({ data: { publicationId: loose.id, readAt: new Date(), status: 'ACTIVE' } });
    expect((await brandChecklist(db, { accountId })).map((l) => [l.product, l.brand])).toEqual([
      ['Aros AR-1', 'Marca Uno'],
      ['Aros AR-1', 'Marca Uno'],
      ['Sin marca en la ficha', null],
    ]);
    expect((await brandChecklist(db, { accountId, brand: 'sin marca' })).map((l) => l.product)).toEqual(['Sin marca en la ficha']);
  });
});
