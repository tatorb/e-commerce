import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { can, parsePermissions } from '@/domain/access';
import { measuresOf } from '@/lib/media';
import { addToPhotoList, finishPhotoListItem, loadPhotoList, movePhotoListItem, removePhotoListItem, resolveListTargets, PhotoListError } from '@/lib/photo-list';

const url = process.env.TEST_DATABASE_URL;
const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url ?? 'postgresql://x' }) });

describe('el permiso Armar la lista de fotos', () => {
  it('lo tienen los administradores y quien lo recibe; sin él no se edita', () => {
    expect(can({ isAdmin: true, permissions: {} }, 'lista_fotos', 'write')).toBe(true);
    expect(can({ isAdmin: false, permissions: parsePermissions({ captura: 'write' }) }, 'lista_fotos', 'write')).toBe(false);
    expect(can({ isAdmin: false, permissions: parsePermissions({ captura: 'write', lista_fotos: 'write' }) }, 'lista_fotos', 'write')).toBe(true);
  });
});

describe.skipIf(!url)('la lista de fotos', () => {
  let accountId = '';
  let a = '';
  let b = '';
  let protocolId = '';
  let steps: string[] = [];
  const VARIANTS = [
    { sku: 'IN-855-00', measure: 'STD' },
    { sku: 'IN-855-50', measure: '0,50' },
  ];
  const [, HALF] = measuresOf(VARIANTS);

  afterAll(async () => {
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE photo_list_items, shoot_checks, shoot_protocols, insur_article_links, product_variants, products, accounts, users CASCADE');
    await db.user.create({ data: { id: 'u1', name: 'Persona', email: 'persona@example.com' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Cuenta' } })).id;
    a = (await db.product.create({ data: { accountId, name: 'Subconjunto IN-855', brand: 'Persan', partNumber: 'IN-855', productType: 'Subconjunto', variants: { create: VARIANTS.map((v, position) => ({ ...v, position })) } } })).id;
    b = (await db.product.create({ data: { accountId, name: 'Subconjunto SP-460', brand: 'Persan', partNumber: 'SP-460', productType: 'Subconjunto', variants: { create: [{ sku: 'SP-460-50', measure: '0,50', position: 0 }] } } })).id;
    const protocol = await db.shootProtocol.create({
      data: { accountId, name: 'Subconjuntos', productType: 'subconjunto', steps: { create: [{ title: 'Frente', position: 0 }, { title: 'Etiqueta', position: 1, kind: 'CHECK' }, { title: 'Del producto', position: 2, kind: 'PRODUCT' }] } },
      include: { steps: { orderBy: { position: 'asc' } } },
    });
    protocolId = protocol.id;
    steps = protocol.steps.map((s) => s.id);
    // El cruce con Insur de la 0,50 del IN-855, con su stock por depósito.
    await db.insurArticleLink.create({ data: { accountId, insurId: 1, code: 'IN-855 050', status: 'CONFIRMED', productId: a, key: HALF.key, stockCordoba: 4, stockSantaFe: 2 } });
  });

  it('una fila por producto y medida, con el protocolo del tipo, el stock de Insur y sin repetir la que no está Registrada', async () => {
    // Solo mostrar no guarda nada.
    const preview = await addToPhotoList(db, { accountId, items: [{ productId: a, variantKey: HALF.key }], userId: 'u1', dryRun: true });
    expect(preview).toEqual([{ productId: a, name: 'Subconjunto IN-855', measure: '0,50', protocol: 'Subconjuntos', added: true, why: null, position: 1 }]);
    expect(await db.photoListItem.count()).toBe(0);
    // Con varias medidas hay que elegir una; con una sola, va esa.
    await expect(addToPhotoList(db, { accountId, items: [{ productId: a }], userId: 'u1' })).rejects.toThrow(PhotoListError);
    const added = await addToPhotoList(db, { accountId, items: [{ productId: a, variantKey: HALF.key }, { productId: b }, { productId: a, variantKey: HALF.key }], userId: 'u1' });
    expect(added.map((x) => [x.name, x.measure, x.added, x.position])).toEqual([
      ['Subconjunto IN-855', '0,50', true, 1],
      ['Subconjunto SP-460', '0,50', true, 2],
      ['Subconjunto IN-855', '0,50', false, null],
    ]);
    const list = await loadPhotoList(db, accountId);
    expect(list.map((r) => [r.order, r.sku, r.name, r.brand, r.measure, r.stockCordoba, r.stockSantaFe, r.protocol, r.stateLabel, r.addedBy])).toEqual([
      [1, 'IN-855-50', 'Subconjunto IN-855', 'Persan', '0,50', 4, 2, 'Subconjuntos', 'Pendiente', 'Persona'],
      [2, 'SP-460-50', 'Subconjunto SP-460', 'Persan', '0,50', null, null, 'Subconjuntos', 'Pendiente', 'Persona'],
    ]);
    // Los pasos Foto de producto no cuentan: se llenan solos.
    expect(list[0].stepsLeft).toEqual(['Frente', 'Etiqueta']);
    // La fila abre el registro con el producto, la medida y el protocolo elegidos.
    expect(Object.fromEntries(new URLSearchParams(list[0].query))).toEqual({ producto: a, medida: HALF.key, protocolo: protocolId, lista: list[0].id });
  });

  it('el estado sale de lo registrado para esa medida: Pendiente, En proceso y Registrado, o finalizada a mano', async () => {
    await addToPhotoList(db, { accountId, items: [{ productId: a, variantKey: HALF.key }, { productId: b }], userId: 'u1' });
    const [first, second] = await loadPhotoList(db, accountId);
    // Un paso de otra medida no cuenta.
    await db.shootCheck.create({ data: { productId: a, shootStepId: steps[1], variantKey: 'sku:IN-855-00 medida:std' } });
    expect((await loadPhotoList(db, accountId))[0].stateLabel).toBe('Pendiente');
    // Un paso de la suya: En proceso.
    await db.shootCheck.create({ data: { productId: a, shootStepId: steps[1], variantKey: HALF.key } });
    let list = await loadPhotoList(db, accountId);
    expect(list[0]).toMatchObject({ stateLabel: 'En proceso', stepsDone: ['Etiqueta'], stepsLeft: ['Frente'] });
    // Todos los pasos, uno de ellos registrado para todas las medidas: Registrado, y queda cuándo.
    await db.shootCheck.create({ data: { productId: a, shootStepId: steps[0], variantKey: null } });
    list = await loadPhotoList(db, accountId);
    expect(list[0]).toMatchObject({ stateLabel: 'Registrado', stepsLeft: [], finishedByHand: false });
    expect((await db.photoListItem.findUniqueOrThrow({ where: { id: first.id } })).finishedAt).not.toBeNull();
    // La otra se finaliza a mano aunque falten pasos, y queda quién.
    await finishPhotoListItem(db, { accountId, itemId: second.id, userId: 'u1' });
    list = await loadPhotoList(db, accountId);
    expect(list[1]).toMatchObject({ stateLabel: 'Registrado', finishedByHand: true, finishedBy: 'Persona', stepsLeft: ['Frente', 'Etiqueta'] });
    // Los filtros.
    expect(await loadPhotoList(db, accountId, { states: ['PENDING', 'IN_PROGRESS'] })).toEqual([]);
    expect((await loadPhotoList(db, accountId, { states: ['DONE'] })).length).toBe(2);
    // Una Registrada se puede volver a agregar: es otra vuelta de fotos.
    expect((await addToPhotoList(db, { accountId, items: [{ productId: b }], userId: 'u1' }))[0].added).toBe(true);
  });

  it('se reordena, se agrega en una posición y se saca', async () => {
    await addToPhotoList(db, { accountId, items: [{ productId: a, variantKey: HALF.key }, { productId: b }], userId: 'u1' });
    const order = async () => (await loadPhotoList(db, accountId)).map((r) => `${r.order} ${r.code} ${r.measure}`);
    expect(await order()).toEqual(['1 IN-855 0,50', '2 SP-460 0,50']);
    const [first] = await loadPhotoList(db, accountId);
    await movePhotoListItem(db, { accountId, itemId: first.id, to: 1 });
    expect(await order()).toEqual(['1 SP-460 0,50', '2 IN-855 0,50']);
    await addToPhotoList(db, { accountId, items: [{ productId: a, variantKey: 'sku:IN-855-00 medida:std', position: 1 }], userId: 'u1' });
    expect(await order()).toEqual(['1 IN-855 STD', '2 SP-460 0,50', '3 IN-855 0,50']);
    await removePhotoListItem(db, { accountId, itemId: first.id });
    expect(await order()).toEqual(['1 IN-855 STD', '2 SP-460 0,50']);
    await expect(removePhotoListItem(db, { accountId, itemId: first.id })).rejects.toThrow('ya no está en la lista');
  });

  it('resuelve el producto por número de pieza o SKU, y crea el producto o la medida que falta con lo mínimo', async () => {
    const found = await resolveListTargets(db, { accountId, userId: 'u1', targets: [{ product: 'in-855', measure: '0.50' }, { product: 'SP-460-50' }] });
    expect(found.items).toEqual([
      { productId: a, variantKey: HALF.key, protocolId: null, position: null },
      { productId: b, variantKey: 'sku:SP-460-50 medida:0.50', protocolId: null, position: null },
    ]);
    await expect(resolveListTargets(db, { accountId, userId: 'u1', targets: [{ product: 'NO-EXISTE' }] })).rejects.toThrow('No hay un producto «NO-EXISTE»');
    await expect(resolveListTargets(db, { accountId, userId: 'u1', targets: [{ product: 'IN-855', measure: '0,75' }] })).rejects.toThrow('no tiene la medida «0,75»');
    // Solo mostrar dice qué crearía, sin crear.
    const create = { name: 'Subconjunto SP-999', productType: 'Subconjunto', brand: 'Persan', partNumber: 'SP-999', sku: 'SP-999-00' };
    const dry = await resolveListTargets(db, { accountId, userId: 'u1', dryRun: true, targets: [{ product: 'SP-999', measure: 'STD', create }, { product: 'IN-855', measure: '0,75', create: { sku: 'IN-855-75' } }] });
    expect(dry.wouldCreate).toEqual(['El producto Subconjunto SP-999, con la medida STD (SKU SP-999-00).', 'La medida 0,75 de Subconjunto IN-855 (SKU IN-855-75).']);
    expect(await db.product.count()).toBe(2);
    const made = await resolveListTargets(db, { accountId, userId: 'u1', targets: [{ product: 'SP-999', measure: 'STD', create }, { product: 'IN-855', measure: '0,75', create: { sku: 'IN-855-75' } }] });
    expect(made.items).toHaveLength(2);
    expect(made.notes).toEqual(expect.arrayContaining(['Se creó el producto Subconjunto SP-999.', 'Se creó la medida 0,75 de Subconjunto IN-855.']));
    expect(await db.product.findFirstOrThrow({ where: { partNumber: 'SP-999' }, include: { variants: true } })).toMatchObject({ brand: 'Persan', productType: 'Subconjunto', variants: [{ sku: 'SP-999-00', measure: 'STD' }] });
    expect(await db.productVariant.count({ where: { productId: a } })).toBe(3);
  });
});
