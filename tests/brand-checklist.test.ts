import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { variantKey } from '@/domain/media';
import { checklistRow, fichaWarrantyOf, warrantyCheck, type ChecklistFacts } from '@/domain/brand-checklist';

// El checklist de una marca: qué tiene hecho cada medida publicada. Datos inventados.

const url = process.env.TEST_DATABASE_URL;

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://sin-base@localhost/sin-base';
});

const { brandChecklist } = await import('@/lib/brand-checklist');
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
  fichaWarranty: '15 días de garantía de fábrica',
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

  it('la garantía: la del canal tiene que ser la de la ficha, y no "Sin garantía"', () => {
    expect(fichaWarrantyOf('15 días de garantía de fábrica')).toEqual({ type: 'factory', amount: 15, unit: 'days' });
    expect(fichaWarrantyOf('6 meses')).toEqual({ type: 'seller', amount: 6, unit: 'months' });
    expect(fichaWarrantyOf('Sin garantía')).toEqual({ type: 'none', amount: null, unit: null });
    expect(fichaWarrantyOf(null)).toBeNull();
    const ficha = '15 días de garantía de fábrica';
    expect(warrantyCheck(ficha, { type: 'factory', amount: 15, unit: 'days' })).toBe('ok');
    expect(warrantyCheck('1 año de garantía de fábrica', { type: 'factory', amount: 12, unit: 'months' })).toBe('ok');
    expect(warrantyCheck(ficha, { type: 'none', amount: null, unit: null })).toBe('falta');
    expect(warrantyCheck(ficha, { type: 'seller', amount: 15, unit: 'days' })).toBe('falta');
    expect(warrantyCheck(ficha, { type: 'factory', amount: 30, unit: 'days' })).toBe('falta');
    // Sin garantía en los dos lados, o sin la de la ficha: falta.
    expect(warrantyCheck('Sin garantía', { type: 'none', amount: null, unit: null })).toBe('falta');
    expect(warrantyCheck(null, { type: 'factory', amount: 15, unit: 'days' })).toBe('falta');
    expect(warrantyCheck(ficha, null)).toBe('falta');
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

  it('una fila por producto y medida, con sus formas de pago; un paso salteado con su resultado guardado es ok, y sin él, falta', async () => {
    const variants = [
      { sku: 'AR-1-00', measure: 'STD' },
      { sku: 'AR-1-50', measure: '0,50' },
    ];
    const p = await db.product.create({ data: { accountId, name: 'Aros AR-1', brand: 'Marca Uno', warranty: '15 días de garantía de fábrica', variants: { create: variants.map((v, position) => ({ ...v, position })) } } });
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
    await db.publication.update({ where: { id: std }, data: { faq: '<p>¿Sirve?</p>', pipelineStatus: 'CORRECTED' } });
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
      informacion: 'falta',
      promociones: 'falta',
      fotos: 'ok',
      fotos_n: 5,
      imagenes_con_texto: 'falta',
      videos: 'falta',
      // La ficha dice 15 días de fábrica y el canal, sin garantía.
      garantia: 'falta',
      corregida: 'ok',
      completa: 'falta',
    });
    expect(row.channelWarranty).toEqual({ type: 'none', amount: null, unit: null });
    // La 0,50 nunca entró al pipeline: su descripción es igual a la del canal, pero no se guardó en el pipeline.
    expect(lines[0].row).toMatchObject({ formas_de_pago: 'falta', descripcion: 'falta', titulo: 'falta', corregida: 'falta' });
    // Por tipo de producto que no existe: nada.
    expect(await brandChecklist(db, { accountId, productType: 'Bielas' })).toEqual([]);
  });
});
