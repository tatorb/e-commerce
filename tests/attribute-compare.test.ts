import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { attributeValueKey, isInternalAttribute, sameAttributeValue } from '@/domain/attribute-values';
import { differsFromChannel } from '@/domain/catalog-data';
import { attributeDiff, faceSummary, faceValues, fingerprint, fingerprintsOf, isOldAttributesPrint, upgradeAttributePrints } from '@/domain/channel-sync';
import type { NameValue } from '@/domain/name-value';
import { TRANSACTION_OPTIONS } from '@/lib/transaction-options';

// Cómo se comparan los datos de catálogo de la app con los del canal: los números con unidad, los datos internos
// del canal y el paso de lo guardado con la comparación vieja a la nueva. Datos inventados.

// La huella de antes: sin marca, con el valor tal cual. Copiada de la comparación vieja para armar lo guardado.
function oldPrint(list: NameValue[]): string {
  const text = list
    .map((a) => `${a.name.replace(/\s+/g, ' ').trim().toLowerCase()}=${a.value.replace(/\s+/g, ' ').trim()}`)
    .filter((l) => !l.endsWith('='))
    .sort()
    .join('\n');
  if (text === '') return '';
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(36)}${(h1 >>> 0).toString(36)}.${text.length.toString(36)}`;
}

const app: NameValue[] = [
  { name: 'Largo del pasador del pistón de motor', value: '62 mm' },
  { name: 'Altura del paquete', value: '10 cm' },
  { name: 'Largo del paquete', value: '20 cm' },
  { name: 'Peso del paquete', value: '2000 g' },
  { name: 'Ancho del paquete', value: '20 cm' },
  { name: 'syi pymes id', value: '0000-inventado' },
];
const channel: NameValue[] = [
  { name: 'Título de catálogo', value: 'Pistones' },
  { name: 'Largo del pasador del pistón de motor', value: '6.2 cm' },
];

describe('datos de catálogo: cómo se comparan', () => {
  it('un número con unidad se compara en su unidad base, con tolerancia de redondeo', () => {
    expect(sameAttributeValue('62 mm', '6.2 cm')).toBe(true);
    expect(sameAttributeValue('62 mm', '6,2 cm')).toBe(true);
    expect(sameAttributeValue('62mm', '0.062 m')).toBe(true);
    expect(sameAttributeValue('2 kg', '2000 g')).toBe(true);
    expect(sameAttributeValue('1 "', '25.4 mm')).toBe(true);
    expect(sameAttributeValue('2.5 pulgadas', '6.35 cm')).toBe(true);
    expect(sameAttributeValue('62 mm', '63 mm')).toBe(false);
    expect(sameAttributeValue('62 mm', '6.21 cm')).toBe(false);
    // Lo que no es un número con una unidad conocida queda como está.
    expect(attributeValueKey('  Monodisco  ')).toBe('Monodisco');
    expect(sameAttributeValue('12 V', '12 v')).toBe(false);
    expect(differsFromChannel('62 mm', '6.2 cm')).toBe(false);
    expect(differsFromChannel('62 mm', '7 cm')).toBe(true);
  });

  it('el empaque que calcula el canal y sus datos internos no cuentan; el empaque del seller sí', () => {
    for (const name of ['Altura del paquete', 'largo del paquete', 'Peso del paquete', 'Ancho del paquete', 'Título de catálogo', 'syi pymes id', 'Orígen del dato del paquete de fábrica']) {
      expect(isInternalAttribute(name)).toBe(true);
    }
    expect(isInternalAttribute('Altura del paquete del seller')).toBe(false);
    expect(isInternalAttribute('Largo del pasador del pistón de motor')).toBe(false);
  });

  it('el caso de los pistones: la app y el canal quedan iguales, sin nada para subir ni para elegir', () => {
    expect(fingerprint('attributes', app)).toBe(fingerprint('attributes', channel));
    expect(attributeDiff(app, channel)).toEqual({ changed: [], added: [], removed: [] });
    // Una diferencia de verdad se sigue viendo.
    const other = [{ name: 'Largo del pasador del pistón de motor', value: '7 cm' }];
    expect(fingerprint('attributes', app)).not.toBe(fingerprint('attributes', other));
    expect(attributeDiff(app, other).changed).toEqual([{ name: 'Largo del pasador del pistón de motor', from: '7 cm', to: '62 mm' }]);
  });

  it('lo guardado con la comparación vieja pasa a la nueva sin perder en qué estaba', () => {
    const real: NameValue[] = [{ name: 'Tipo de embrague', value: 'Bidisco' }];
    const other: NameValue[] = [{ name: 'Tipo de embrague', value: 'Monodisco' }];
    // Lo acordado coincidía con el canal: la app cambió, sigue para subir.
    const draft = upgradeAttributePrints({ app: real, channel: other, prints: { attributes: oldPrint(other) }, agreed: { attributes: oldPrint(other) } })!;
    expect(draft.print).toBe(fingerprint('attributes', other));
    expect(draft.agreed).toBe(fingerprint('attributes', other));
    // Lo acordado coincidía con la app: cambió el canal, sigue para traer.
    expect(upgradeAttributePrints({ app: real, channel: other, prints: { attributes: oldPrint(other) }, agreed: { attributes: oldPrint(real) } })!.agreed).toBe(fingerprint('attributes', real));
    // No coincidía con ninguno: sigue sin coincidir, y ya no es de la vieja.
    const choose = upgradeAttributePrints({ app: real, channel: other, prints: { attributes: oldPrint(other) }, agreed: { attributes: 'otra.1' } })!;
    expect(choose.agreed).not.toBe(fingerprint('attributes', real));
    expect(choose.agreed).not.toBe(fingerprint('attributes', other));
    expect(isOldAttributesPrint(choose.agreed)).toBe(false);
    // Ya pasado: nada que hacer.
    expect(upgradeAttributePrints({ app: real, channel: other, prints: { attributes: draft.print }, agreed: { attributes: draft.agreed } })).toBeNull();
    // Los pistones: lo acordado era lo que se subió desde la app; al pasar, quedan iguales los tres.
    const pistons = upgradeAttributePrints({ app, channel, prints: { attributes: oldPrint(channel) }, agreed: { attributes: oldPrint(app) } })!;
    expect(pistons.print).toBe(fingerprint('attributes', app));
    expect(pistons.agreed).toBe(fingerprint('attributes', app));
  });

  it('lo acordado que era el canal con datos internos que después dejó de mandar: el cambio es de la app, queda para subir', () => {
    // Lo acordado: lo que tenía el canal cuando todavía mandaba su empaque. Después la app cambió un dato.
    const then: NameValue[] = [
      { name: 'Incluye rulemán de empuje', value: 'No' },
      { name: 'Altura del paquete', value: '10 cm' },
      { name: 'syi pymes id', value: '0000-inventado' },
    ];
    const mine: NameValue[] = [{ name: 'Incluye rulemán de empuje', value: 'Sí' }, then[1], then[2]];
    const theirs: NameValue[] = [then[0], then[2]];
    const moved = upgradeAttributePrints({ app: mine, channel: theirs, prints: { attributes: oldPrint(theirs) }, agreed: { attributes: oldPrint(then) } })!;
    expect(moved.agreed).toBe(fingerprint('attributes', theirs));
    const p = { title: 'T', description: null, attributes: mine, quantities: null, warranty: null, price: null, installments: null, discount: null };
    const prints = fingerprintsOf(faceValues(p));
    expect(faceSummary(prints, { fingerprints: { title: prints.title, attributes: moved.print }, agreed: { title: prints.title, attributes: moved.agreed }, price: null, installments: null, discount: null }).draft).toEqual(['attributes']);
  });

  it('mientras lo guardado es de la comparación vieja, los datos de catálogo no figuran ni para subir ni para elegir', () => {
    const p = { title: 'T', description: null, attributes: app, quantities: null, warranty: null, price: null, installments: null, discount: null };
    const prints = fingerprintsOf(faceValues(p));
    const stored = { fingerprints: { title: prints.title, attributes: oldPrint(channel) }, agreed: { title: prints.title, attributes: 'otra.1' }, price: null, installments: null, discount: null };
    expect(faceSummary(prints, stored)).toEqual({ draft: [], choose: [], rejected: [] });
  });
});

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('datos de catálogo en la base', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }), transactionOptions: TRANSACTION_OPTIONS });
  let accountId = '';
  let id = '';

  afterAll(async () => {
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE channel_syncs, channel_copies, channel_sync_changes, measurements, publications, products, stores, channels, accounts, users CASCADE');
    const ch = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Prueba' } })).id;
    const storeId = (await db.store.create({ data: { accountId, channelId: ch.id, name: 'TIENDA' } })).id;
    const productId = (await db.product.create({ data: { accountId, name: 'Pistones de prueba' } })).id;
    id = (await db.publication.create({ data: { productId, storeId, externalId: 'MLA1', title: 'Pistones', attributes: app } })).id;
    // Como quedó después de subir con la comparación vieja: lo acordado es lo de la app y el canal devolvió otra unidad.
    await db.channelCopy.create({ data: { publicationId: id, readAt: new Date(), status: 'ACTIVE', title: 'Pistones', attributes: channel, fingerprints: { title: fingerprint('title', 'Pistones'), attributes: oldPrint(channel) }, agreed: { title: fingerprint('title', 'Pistones'), attributes: oldPrint(app) } } });
  });

  const state = async () => {
    const p = await db.publication.findUniqueOrThrow({ where: { id }, include: { channelCopy: true } });
    return faceSummary(fingerprintsOf(faceValues(p)), p.channelCopy);
  };

  it('pasa las huellas guardadas a la comparación nueva: los pistones dejan de estar para elegir', async () => {
    const { upgradeCatalogPrints } = await import('@/lib/channel-sync');
    expect(await upgradeCatalogPrints(db)).toEqual({ upgraded: 1, pending: false });
    expect(await state()).toEqual({ draft: [], choose: [], rejected: [] });
    // La segunda vez no hay nada que pasar.
    expect(await upgradeCatalogPrints(db)).toEqual({ upgraded: 0, pending: false });
    // Un cambio de verdad en la app queda para subir.
    await db.publication.update({ where: { id }, data: { attributes: [...app.slice(1), { name: 'Largo del pasador del pistón de motor', value: '70 mm' }] } });
    expect((await state()).draft).toEqual(['attributes']);
  });

  it('lista los datos de catálogo distintos del canal, con su estado y cada campo, y deja filtrar', async () => {
    const { upgradeCatalogPrints } = await import('@/lib/channel-sync');
    const { listCatalogDifferences, summarizeDifferences } = await import('@/lib/catalog-differences');
    await upgradeCatalogPrints(db);
    // Los pistones quedaron iguales: no hay ninguna diferencia.
    expect(await listCatalogDifferences(db, accountId)).toEqual([]);
    await db.publication.update({ where: { id }, data: { attributes: [{ name: 'Largo del pasador del pistón de motor', value: '70 mm' }, { name: 'Código OEM', value: 'A-1' }], pipelineStatus: 'CORRECTED' } });
    const list = await listCatalogDifferences(db, accountId);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ externalId: 'MLA1', state: 'por subir', pipelineStatus: 'CORRECTED' });
    expect(list[0].fields).toEqual([
      { id: null, name: 'Largo del pasador del pistón de motor', app: '70 mm', channel: '6.2 cm' },
      { id: null, name: 'Código OEM', app: 'A-1', channel: null },
    ]);
    expect(summarizeDifferences(list, () => 'Corregida')).toMatchObject({ publications: 1, families: 1, byState: { 'por subir': 1 }, byPipeline: { Corregida: 1 } });
    expect(await listCatalogDifferences(db, accountId, { field: 'código oem' })).toHaveLength(1);
    expect(await listCatalogDifferences(db, accountId, { field: 'OTRO' })).toEqual([]);
    expect(await listCatalogDifferences(db, accountId, { state: ['para elegir'] })).toEqual([]);
    expect(await listCatalogDifferences(db, accountId, { pipeline: ['UNTOUCHED'] })).toEqual([]);
  });

  it('la limpieza cuenta primero y borra solo de la app, sin cambiar en qué está la publicación', async () => {
    const { cleanInternalCatalogData } = await import('@/lib/catalog-clean');
    const { upgradeCatalogPrints } = await import('@/lib/channel-sync');
    await upgradeCatalogPrints(db);
    const counted = await cleanInternalCatalogData(db, { accountId, dryRun: true });
    expect(counted).toMatchObject({ publications: 1, values: 5 });
    expect((await db.publication.findUniqueOrThrow({ where: { id } })).attributes).toHaveLength(6);
    await cleanInternalCatalogData(db, { accountId, dryRun: false });
    expect((await db.publication.findUniqueOrThrow({ where: { id } })).attributes).toEqual([{ name: 'Largo del pasador del pistón de motor', value: '62 mm' }]);
    expect(await state()).toEqual({ draft: [], choose: [], rejected: [] });
    expect((await cleanInternalCatalogData(db, { accountId, dryRun: true })).publications).toBe(0);
  });
});
