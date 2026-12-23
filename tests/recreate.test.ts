import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';

// Recrear un producto en otra categoría: el canal está simulado. Datos inventados.

const url = process.env.TEST_DATABASE_URL;

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://sin-base@localhost/sin-base';
});

// Lo que pasa, en orden: crear la principal, crear cada opción, leer, finalizar.
const steps: string[] = [];
let failPlan: number | null = null;
let nextCode = 500;
// Si el canal dejó la nueva en la familia de la otra medida.
let inFamily: boolean | null = true;

vi.mock('@/lib/channel-create', async (orig) => {
  const real = await orig<typeof import('@/lib/channel-create')>();
  return {
    ...real,
    createChecks: async (_db: unknown, args: { recreate?: boolean }) => ({
      channelName: 'Mercado Libre',
      blocked: null,
      checks: [{ label: 'Categoría en Mercado Libre', ok: false, detail: 'Las otras están en otra categoría.', blocking: !args.recreate }],
      ready: true,
      listingTypes: [{ value: 'clasica', label: 'Clásica' }],
      categoryId: null,
      price: 72631,
      measures: [],
      published: [],
      stock: { quantity: 2, quantities: {} },
    }),
    createInChannel: async (db: PrismaClient, args: { publicationId: string; price: number; recreate?: boolean }) => {
      const code = `MLA${nextCode++}`;
      steps.push(`crear principal ${code} a ${args.price}${args.recreate ? ' recreando' : ''}`);
      await db.publication.update({ where: { id: args.publicationId }, data: { externalId: code, channelStatus: 'ACTIVE' } });
      await db.channelCopy.create({ data: { publicationId: args.publicationId, readAt: new Date(), status: 'ACTIVE', channelProductId: 'UP-NUEVO', categoryId: 'MLA458878' } });
      return { externalId: code, url: null, warnings: [], confirmed: true, created: [], family: null };
    },
    sameChannelFamily: async () => inFamily,
  };
});
vi.mock('@/lib/sale-option-copy', async (orig) => {
  const real = await orig<typeof import('@/lib/sale-option-copy')>();
  return {
    ...real,
    createSaleOption: async (db: PrismaClient, args: { publicationId: string; plan: number; price?: number; recreate?: boolean }) => {
      if (args.plan === failPlan) throw new real.SaleOptionCopyError('Mercado Libre no la creó: inventado.');
      const main = await db.publication.findUniqueOrThrow({ where: { id: args.publicationId } });
      const code = `MLA${nextCode++}`;
      steps.push(`crear opción ${args.plan} a ${args.price}${args.recreate ? ' recreando' : ''}`);
      const p = await db.publication.create({ data: { productId: main.productId, storeId: main.storeId, externalId: code, mainOptionId: main.id, installments: args.plan, channelStatus: 'ACTIVE' } });
      await db.channelCopy.create({ data: { publicationId: p.id, readAt: new Date(), status: 'ACTIVE', installments: args.plan } });
      return { id: p.id, externalId: code, url: null, plan: String(args.plan), price: args.price ?? 0, joined: true, warnings: [] };
    },
  };
});
vi.mock('@/lib/channel-sync', () => ({
  readOne: async (_db: unknown, args: { publicationId: string }) => {
    steps.push(`leer ${args.publicationId}`);
    return [];
  },
}));
// Mercado Libre no deja finalizar una en revisión, hasta que sale de revisión.
const stillUnderReview = new Set<string>();
// Una falla de red al finalizar esa: corta la vuelta a mitad, una sola vez.
let gatewayAt: string | null = null;
vi.mock('@/lib/channel-status', () => ({
  changeStatus: async (db: PrismaClient, args: { publicationIds: string[] }) => {
    const done: { id: string; title: null }[] = [];
    const failed: { id: string; title: null; message: string }[] = [];
    for (const id of args.publicationIds) {
      const p = await db.publication.findUniqueOrThrow({ where: { id } });
      if (p.externalId === gatewayAt) {
        gatewayAt = null;
        throw new Error('Bad Gateway');
      }
      steps.push(`finalizar ${p.externalId}`);
      if (stillUnderReview.has(id)) failed.push({ id, title: null, message: 'Está en revisión.' });
      else {
        await db.publication.update({ where: { id }, data: { channelStatus: 'CLOSED' } });
        await db.channelCopy.updateMany({ where: { publicationId: id }, data: { status: 'CLOSED' } });
        done.push({ id, title: null });
      }
    }
    return { done, failed };
  },
  // Sacarla de la venta: finalizar y, si el canal no deja, eliminar. offSale dice qué responde el canal a cada paso.
  takeOffSale: async (db: PrismaClient, args: { publicationId: string }) => {
    const p = await db.publication.findUniqueOrThrow({ where: { id: args.publicationId } });
    if (p.channelStatus === 'CLOSED' || p.channelStatus === 'DELETED') return { done: true, status: p.channelStatus, attempts: [] };
    const attempts: { step: 'close' | 'delete'; error: string; transient: boolean }[] = [];
    for (const step of ['close', 'delete'] as const) {
      if (step === 'delete' && p.channelStatus !== 'UNDER_REVIEW' && p.channelStatus !== 'INACTIVE') break;
      steps.push(`${step === 'close' ? 'finalizar' : 'eliminar'} ${p.externalId}`);
      const answer = stillUnderReview.has(p.id) ? offSale(step) : null;
      if (answer) {
        attempts.push({ step, ...answer });
        continue;
      }
      const to = step === 'close' ? 'CLOSED' : 'DELETED';
      await db.publication.update({ where: { id: p.id }, data: { channelStatus: to } });
      await db.channelCopy.updateMany({ where: { publicationId: p.id }, data: { status: to } });
      return { done: true, status: to, attempts };
    }
    return { done: false, status: p.channelStatus, attempts };
  },
}));
// Lo que responde el canal al finalizar y al eliminar una en revisión. Null: lo acepta.
let offSale: (step: 'close' | 'delete') => { error: string; transient: boolean } | null = (step) => ({ error: step === 'close' ? 'Mercado Libre no deja este cambio por el estado de la publicación: item.status.not_modifiable' : 'Mercado Libre no deja eliminarla: solo se elimina una finalizada.', transient: false });

const { planRecreate, applyRecreate, closePendingPass, listPendingClose, RecreateError, attributesForCategory } = await import('@/lib/recreate');
const { categoryAlerts } = await import('@/lib/channel-category');

describe.skipIf(!url)('recrear un producto en otra categoría', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  let accountId = '';
  let storeId = '';
  let productId = '';
  let oldMain = '';
  let three = '';
  let nine = '';
  let fresh = '';

  afterAll(async () => {
    await db.$disconnect();
  });

  beforeEach(async () => {
    steps.length = 0;
    failPlan = null;
    inFamily = true;
    stillUnderReview.clear();
    gatewayAt = null;
    await db.$executeRawUnsafe('TRUNCATE promotion_options, publication_clips, product_videos, text_images, tasks, channel_copies, channel_sync_changes, publication_notes, pipeline_movements, publications, products, stores, channels, accounts, users CASCADE');
    await db.user.create({ data: { id: 'u1', name: 'Persona', email: 'persona@example.com' } });
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Cuenta de prueba' } })).id;
    storeId = (await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA' } })).id;
    productId = (await db.product.create({ data: { accountId, name: 'Combo juntas y bulones', productType: 'Otros' } })).id;
    const old = async (code: string, plan: number, price: number, status: 'ACTIVE' | 'UNDER_REVIEW', extra: Record<string, unknown> = {}) => {
      const p = await db.publication.create({ data: { productId, storeId, externalId: code, title: 'Combo viejo', installments: plan, price, channelStatus: status, ...extra } });
      await db.channelCopy.create({ data: { publicationId: p.id, readAt: new Date(), status, installments: plan, price, categoryId: 'MLA458790' } });
      return p.id;
    };
    oldMain = await old('MLA100', 0, 72631, 'ACTIVE', { pipelineStatus: 'IN_PIPELINE', pipelineStep: 'PRICE' });
    three = await old('MLA103', 3, 83868, 'ACTIVE', { mainOptionId: oldMain });
    nine = await old('MLA109', 9, 99861, 'UNDER_REVIEW', { mainOptionId: oldMain });
    // Una finalizada no cuenta.
    await old('MLA112', 12, 108057, 'ACTIVE', { mainOptionId: oldMain, channelStatus: 'CLOSED' }).then((id) => db.channelCopy.update({ where: { publicationId: id }, data: { status: 'CLOSED' } }));
    fresh = (await db.publication.create({ data: { productId, storeId, title: 'Combo nuevo', channelStatus: 'UNPUBLISHED', channelCategory: 'MLA458878', pipelineStatus: 'UNTOUCHED' } })).id;
    await db.publicationNote.create({ data: { accountId, publicationId: oldMain, text: 'Falta confirmar stock.', authorId: 'u1' } });
  });

  it('el plan muestra las vivas con su forma de cobro, precio y estado, y qué se crea, sin cambiar nada', async () => {
    const plan = await planRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true });
    expect(plan.category).toMatchObject({ id: 'MLA458878', name: 'Kits de Juntas' });
    expect(plan.newMain).toMatchObject({ id: fresh, created: false });
    expect(plan.old.map((o) => [o.externalId, o.planLabel, o.price, o.statusLabel, o.main, Boolean(o.closeBlocked)])).toEqual([
      ['MLA100', 'Sin cuotas', 72631, 'Activa', true, false],
      ['MLA103', '3 cuotas', 83868, 'Activa', false, false],
      ['MLA109', '9 cuotas', 99861, 'En revisión', false, true],
    ]);
    expect(plan.toCreate).toEqual([
      { plan: 0, label: 'Sin cuotas', price: 72631, main: true },
      { plan: 3, label: '3 cuotas', price: 83868, main: false },
      { plan: 9, label: '9 cuotas', price: 99861, main: false },
    ]);
    expect(plan.missing).toEqual([]);
    expect(steps).toEqual([]);
    expect((await db.publication.findUniqueOrThrow({ where: { id: fresh } })).externalId).toBeNull();
    // Sin las formas de cobro, solo la principal.
    expect((await planRecreate(db, { accountId, publicationId: oldMain, categoryId: 'MLA458878', allPlans: false })).toCreate).toHaveLength(1);
  });

  it('crea la nueva y sus opciones, pasa el trabajo, y recién al final finaliza las viejas; la que está en revisión queda pendiente', async () => {
    stillUnderReview.add(nine);
    const r = await applyRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true, userId: 'u1' });
    const order = steps.filter((s) => !s.startsWith('leer'));
    expect(order).toEqual(['crear principal MLA500 a 72631 recreando', 'crear opción 3 a 83868 recreando', 'crear opción 9 a 99861 recreando', 'finalizar MLA100', 'finalizar MLA103', 'finalizar MLA109', 'eliminar MLA109']);
    expect(steps.filter((s) => s.startsWith('leer'))).toHaveLength(3);
    expect(r.closed).toEqual(['MLA100', 'MLA103']);
    // A la que está en revisión también se le pidió al canal: como no dejó, queda pendiente con lo que respondió.
    expect(r.pending).toEqual([{ externalId: 'MLA109', why: expect.stringContaining('item.status.not_modifiable') }]);
    // El trabajo del pipeline está en la nueva, con las notas.
    expect(await db.publication.findUniqueOrThrow({ where: { id: fresh } })).toMatchObject({ pipelineStatus: 'IN_PIPELINE', pipelineStep: 'PRICE', externalId: 'MLA500' });
    // La nota de la vieja, más la que dice desde cuál se recreó.
    expect((await db.publicationNote.findMany({ where: { publicationId: fresh }, orderBy: { createdAt: 'asc' } })).map((n) => n.text)).toEqual(['Falta confirmar stock.', expect.stringMatching(/^Recreada desde MLA100\. El producto se recreó en .*como MLA500\.$/)]);
    // Lo que falta queda dicho en palabras: la que no se pudo finalizar.
    expect(r.pendingSteps).toContainEqual(expect.stringContaining('Finalizar MLA109 en el canal'));
    // La pendiente, con su tarea y en Por finalizar.
    const pending = await listPendingClose(db, accountId);
    expect(pending.map((p) => p.externalId)).toEqual(['MLA109']);
    const task = await db.task.findFirstOrThrow({ include: { publications: true } });
    expect(task.title).toBe('Finalizar MLA109 en el canal');
    expect(task.publications.map((t) => t.publicationId)).toEqual([nine]);

    // Cada hora se reintenta: mientras siga en revisión, queda; cuando se puede, se finaliza y la tarea se cierra.
    steps.length = 0;
    expect(await closePendingPass(db)).toEqual({ closed: 0, still: 1, manual: 0 });
    // Se le pidió al canal de verdad, aunque esté en revisión: finalizar y, como no dejó, eliminar.
    expect(steps).toEqual(['finalizar MLA109', 'eliminar MLA109']);
    // Lo que respondió el canal queda en la publicación y en la tarea.
    expect(await db.publication.findUniqueOrThrow({ where: { id: nine } })).toMatchObject({ closeTries: 1, closeManual: false, closeLastError: expect.stringContaining('Finalizar: Mercado Libre no deja este cambio por el estado de la publicación: item.status.not_modifiable Eliminar: Mercado Libre no deja eliminarla') });
    const described = (await db.task.findFirstOrThrow()).description;
    expect(described).toContain('- MLA109: 1 intento, el último el');
    expect(described).toContain('item.status.not_modifiable');
    expect(described).toContain('La app lo reintenta cada hora');
    stillUnderReview.clear();
    expect(await closePendingPass(db)).toEqual({ closed: 1, still: 0, manual: 0 });
    expect(await listPendingClose(db, accountId)).toEqual([]);
    expect((await db.task.findFirstOrThrow()).status).toBe('DONE');
  });

  it('la nueva hereda de la vieja responder solo, el clip, las notas y las formas de cobro afuera de promociones, sin duplicar al retomar', async () => {
    await db.publication.update({ where: { id: oldMain }, data: { autoAnswer: true } });
    const video = await db.productVideo.create({ data: { productId, driveFileId: 'clip-1', name: 'clip · editado.mp4', mimeType: 'video/mp4', origin: 'DRIVE' } });
    await db.publicationClip.createMany({ data: [oldMain, three].map((publicationId) => ({ publicationId, videoId: video.id, uploadedAt: new Date('2026-12-01T10:00:00Z') })) });
    // Una nota escrita en una forma de cobro: no viaja con el trabajo del pipeline.
    await db.publicationNote.create({ data: { accountId, publicationId: three, text: 'La de 3 cuotas vende más.', authorId: 'u1', createdAt: new Date('2026-12-02T10:00:00Z') } });
    await db.promotionOption.create({ data: { publicationId: three, excluded: true, why: 'Sin margen' } });
    // Se corta al finalizar: lo heredado ya quedó, y al retomar no se repite.
    gatewayAt = 'MLA103';
    await expect(applyRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true, userId: 'u1' })).rejects.toThrow('Bad Gateway');
    const r = await applyRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true, userId: 'u1' });
    const nuevas = await db.publication.findMany({ where: { OR: [{ id: fresh }, { mainOptionId: fresh }] }, select: { id: true, installments: true, autoAnswer: true } });
    nuevas.sort((x, y) => (x.installments ?? 0) - (y.installments ?? 0));
    expect(nuevas.map((n) => [n.installments ?? 0, n.autoAnswer])).toEqual([[0, true], [3, true], [9, true]]);
    // El clip queda elegido en las tres nuevas y en la cola: en el canal la nueva es otro producto.
    const clips = await db.publicationClip.findMany({ where: { publicationId: { in: nuevas.map((n) => n.id) } } });
    expect(clips).toHaveLength(3);
    expect(clips.every((c) => c.videoId === video.id && c.uploadedAt === null && c.uploadAskedAt !== null)).toBe(true);
    // Las notas: la de la principal, la de la forma de cobro, y la que dice de dónde salió. Una sola vez cada una.
    const notes = (await db.publicationNote.findMany({ where: { publicationId: fresh }, orderBy: { createdAt: 'asc' } })).map((n) => n.text);
    expect(notes).toHaveLength(3);
    expect(notes).toEqual(expect.arrayContaining(['Falta confirmar stock.', 'La de 3 cuotas vende más.', expect.stringMatching(/^Recreada desde MLA100\./)]));
    // La de 3 cuotas sigue afuera de las promociones en la nueva.
    const out = await db.promotionOption.findMany({ where: { publicationId: { in: nuevas.map((n) => n.id) } }, select: { publicationId: true, excluded: true, why: true } });
    expect(out).toEqual([{ publicationId: nuevas[1].id, excluded: true, why: 'Sin margen' }]);
    expect(r.inherited.map((s) => [s.key, s.done])).toEqual([['auto_answer', true], ['clips', true], ['notes', true], ['promotions', expect.any(Boolean)]]);
    // El almanaque no se arma sin ciclo de vida: queda dicho entre lo pendiente, sin frenar lo demás.
    const promo = r.inherited.find((s) => s.key === 'promotions')!;
    if (!promo.done) expect(r.pendingSteps).toContainEqual(expect.stringContaining('Almanaque de promociones'));
  });

  it('si la medida ya tiene una viva en la categoría destino, esa es la nueva: no se crea otra principal ni se la finaliza, solo las formas de cobro que le faltan', async () => {
    // Creada por otro camino: ya está en la categoría destino, sin cuotas, y en la app cuelga de la principal vieja.
    const there = await db.publication.create({ data: { productId, storeId, externalId: 'MLA700', title: 'Combo viejo', installments: 0, price: 72631, channelStatus: 'ACTIVE', mainOptionId: oldMain } });
    await db.channelCopy.create({ data: { publicationId: there.id, readAt: new Date(), status: 'ACTIVE', installments: 0, price: 72631, categoryId: 'MLA458878' } });
    const plan = await planRecreate(db, { accountId, publicationId: there.id, categoryId: 'MLA458878', allPlans: true });
    expect(plan.resume).toMatchObject({ newMainId: there.id, externalId: 'MLA700', adopted: true });
    // No figura entre las viejas, y no se crea otra sin cuotas.
    expect(plan.old.map((o) => o.externalId)).toEqual(['MLA100', 'MLA103', 'MLA109']);
    expect(plan.toCreate).toEqual([
      { plan: 3, label: '3 cuotas', price: 83868, main: false },
      { plan: 9, label: '9 cuotas', price: 99861, main: false },
    ]);
    expect(plan.notes.join(' ')).toContain('MLA700 ya está viva en Kits de Juntas (MLA458878): se toma como la nueva');
    // Pedida por una vieja, da el mismo plan.
    expect((await planRecreate(db, { accountId, publicationId: oldMain, categoryId: 'MLA458878', allPlans: true })).resume).toMatchObject({ newMainId: there.id, adopted: true });

    stillUnderReview.add(nine);
    steps.length = 0;
    const r = await applyRecreate(db, { accountId, publicationId: there.id, categoryId: 'MLA458878', allPlans: true, userId: 'u1' });
    expect(steps.filter((s) => !s.startsWith('leer'))).toEqual(['crear opción 3 a 83868 recreando', 'crear opción 9 a 99861 recreando', 'finalizar MLA100', 'finalizar MLA103', 'finalizar MLA109', 'eliminar MLA109']);
    expect(r.newMainId).toBe(there.id);
    expect(r.closed).toEqual(['MLA100', 'MLA103']);
    // Pasa a ser la principal nueva, con sus opciones, y sigue viva.
    expect(await db.publication.findUniqueOrThrow({ where: { id: there.id } })).toMatchObject({ mainOptionId: null, recreatedFromId: oldMain, channelStatus: 'ACTIVE' });
    expect(await db.publication.count({ where: { mainOptionId: there.id } })).toBe(2);
    expect((await listPendingClose(db, accountId)).map((p) => p.externalId)).toEqual(['MLA109']);
  });

  it('si el canal dice que no tres veces, deja de reintentar y la tarea pide hacerlo a mano; una falla pasajera no cuenta', async () => {
    stillUnderReview.add(nine);
    await applyRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true, userId: 'u1' });
    // Una falla pasajera del canal: no cuenta como intento.
    const before = offSale;
    offSale = () => ({ error: 'Mercado Libre no respondió (código 502)', transient: true });
    expect(await closePendingPass(db)).toEqual({ closed: 0, still: 1, manual: 0 });
    expect((await db.publication.findUniqueOrThrow({ where: { id: nine } })).closeTries).toBe(0);
    offSale = before;
    expect(await closePendingPass(db)).toEqual({ closed: 0, still: 1, manual: 0 });
    expect(await closePendingPass(db)).toEqual({ closed: 0, still: 1, manual: 0 });
    expect(await closePendingPass(db)).toEqual({ closed: 0, still: 0, manual: 1 });
    expect(await db.publication.findUniqueOrThrow({ where: { id: nine } })).toMatchObject({ closeTries: 3, closeManual: true });
    const task = await db.task.findFirstOrThrow();
    expect(task.status).not.toBe('DONE');
    expect(task.description).toContain('- MLA109: 3 intentos');
    expect(task.description).toContain('Ya no se reintenta.');
    expect(task.description).toContain('Hay que eliminarlas a mano en su panel');
    // Ya no se le pide más al canal.
    steps.length = 0;
    expect(await closePendingPass(db)).toEqual({ closed: 0, still: 0, manual: 1 });
    expect(steps).toEqual([]);
    // Cuando alguien la elimina a mano y la lectura la trae eliminada, sale de la lista y la tarea se cierra.
    await db.publication.update({ where: { id: nine }, data: { channelStatus: 'DELETED' } });
    expect(await closePendingPass(db)).toEqual({ closed: 1, still: 0, manual: 0 });
    expect(await listPendingClose(db, accountId)).toEqual([]);
    expect((await db.task.findFirstOrThrow()).status).toBe('DONE');
  });

  it('anotar por finalizar una que no tenía tarea, sin repetir las que ya están anotadas', async () => {
    const { markPendingClose } = await import('@/lib/recreate');
    const first = await markPendingClose(db, { accountId, publicationIds: [nine, three], why: 'Ya fueron reemplazadas.', userId: 'u1' });
    expect(first.added).toEqual(expect.arrayContaining(['MLA109', 'MLA103']));
    expect(await db.task.count()).toBe(1);
    const again = await markPendingClose(db, { accountId, publicationIds: [nine], why: 'Ya fueron reemplazadas.', userId: 'u1' });
    expect(again).toEqual({ taskId: null, added: [] });
    expect(await db.task.count()).toBe(1);
  });

  it('la nueva sin fotos toma las de la vieja en el mismo orden: 3 del canal tal cual y 3 imágenes con texto', async () => {
    // En el canal: 3 fotos reales y 3 imágenes con texto, alternadas. Dos son de la app, una del Drive.
    await db.channelCopy.update({
      where: { publicationId: oldMain },
      data: { photos: ['https://ml/F1.jpg', 'https://ml/T1.jpg', 'https://ml/F2.jpg', 'https://ml/T2.jpg', 'https://ml/F3.jpg', 'https://ml/T3.jpg'], photoIds: ['F1', 'T1', 'F2', 'T2', 'F3', 'T3'] },
    });
    const piece = (slot: number, extra: Record<string, unknown> = {}) =>
      db.textImage.create({ data: { accountId, content: { titulo: `Imagen ${slot}` }, slot, mediaPlace: slot + 1, pngRef: `drive:png-${slot}`, pngAt: new Date('2026-11-19'), ...extra } });
    const t1 = await piece(1);
    const t2 = await piece(2);
    const drive = await piece(9, { fromDrive: true, fileName: 'medidas.png', fileType: 'image/png', mediaPlace: null });
    for (const [t, photo] of [[t1, 'T1'], [t2, 'T2'], [drive, 'T3']] as const) {
      await db.publicationTextImage.create({ data: { publicationId: oldMain, textImageId: t.id, channelPhotoId: photo } });
    }

    const plan = await planRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true });
    expect(plan.notes.some((n) => n.includes('se le copian las de MLA100'))).toBe(true);
    await applyRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true, userId: 'u1' });

    const media = (await db.publication.findUniqueOrThrow({ where: { id: fresh } })).media as { kind: string; id: string }[];
    expect(media.map((m) => m.kind)).toEqual(['channel', 'text', 'channel', 'text', 'channel', 'text']);
    expect(media.filter((m) => m.kind === 'channel').map((m) => m.id)).toEqual(['F1', 'F2', 'F3']);
    // Las de la app se copian a la nueva, con su contenido, su lugar fijo y su PNG; la del Drive es la misma.
    const [c1, c2, c3] = media.filter((m) => m.kind === 'text').map((m) => m.id);
    expect([c1, c2]).not.toContain(t1.id);
    expect(c3).toBe(drive.id);
    expect(await db.textImage.findUniqueOrThrow({ where: { id: c1 } })).toMatchObject({ slot: 1, mediaPlace: 2, pngRef: 'drive:png-1', content: { titulo: 'Imagen 1' } });
    expect((await db.publicationTextImage.findMany({ where: { publicationId: fresh } })).map((l) => l.textImageId).sort()).toEqual([c1, c2, c3].sort());
    // La vieja sigue con las suyas.
    expect((await db.publicationTextImage.findMany({ where: { publicationId: oldMain } })).map((l) => l.textImageId).sort()).toEqual([t1.id, t2.id, drive.id].sort());
  });

  it('no hereda el Tipo de vehículo ni lo que no es del formulario de la categoría destino', () => {
    expect(
      attributesForCategory(
        [
          { name: 'Tipo de vehículo', value: 'Línea Pesada' },
          { name: 'Tornillos de tapa incluidos', value: 'Sí' },
          { name: 'Título de catálogo', value: 'Combo viejo' },
        ],
        ['Tornillos de tapa incluidos', 'Tipo de vehículo', 'IVA'],
      ),
    ).toEqual([{ name: 'Tornillos de tapa incluidos', value: 'Sí' }]);
  });

  it('si se corta a mitad de finalizar, al volver a llamarla retoma: no crea la nueva de nuevo y finaliza las que quedan', async () => {
    await db.publication.update({ where: { id: nine }, data: { channelStatus: 'ACTIVE' } });
    await db.channelCopy.update({ where: { publicationId: nine }, data: { status: 'ACTIVE' } });
    gatewayAt = 'MLA103';
    await expect(applyRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true, userId: 'u1' })).rejects.toThrow('Bad Gateway');
    expect(steps.filter((x) => x.startsWith('crear'))).toHaveLength(3);
    expect(steps).toContain('finalizar MLA100');

    steps.length = 0;
    const plan = await planRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true });
    expect(plan.resume?.newMainId).toBe(fresh);
    expect(plan.resume?.existing.map((e) => e.plan).sort()).toEqual([0, 3, 9]);
    expect(plan.old.map((o) => o.externalId)).toEqual(['MLA103', 'MLA109']);
    expect(plan.toCreate).toEqual([]);
    const r = await applyRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true, userId: 'u1' });
    expect(steps.filter((x) => x.startsWith('crear'))).toEqual([]);
    expect(r.closed.sort()).toEqual(['MLA103', 'MLA109']);
    // El trabajo del pipeline pasó una sola vez: la nueva sigue en Precio.
    expect((await db.publication.findUniqueOrThrow({ where: { id: fresh } })).pipelineStep).toBe('PRICE');
    expect(await db.publication.count({ where: { productId, externalId: { not: null }, channelStatus: 'ACTIVE' } })).toBe(3);
  });

  it('si se corta al crear una opción, al volver a llamarla crea solo la que falta', async () => {
    failPlan = 9;
    await expect(applyRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true, userId: 'u1' })).rejects.toThrow('retoma');
    failPlan = null;
    steps.length = 0;
    await applyRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true, userId: 'u1' });
    expect(steps.filter((x) => x.startsWith('crear'))).toEqual(['crear opción 9 a 99861 recreando']);
  });

  it('si una opción nueva no se crea, no finaliza ninguna vieja', async () => {
    failPlan = 3;
    await expect(applyRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true, userId: 'u1' })).rejects.toThrow('no se finalizaron');
    expect(steps.some((s) => s.startsWith('finalizar'))).toBe(false);
    expect((await db.publication.findUniqueOrThrow({ where: { id: oldMain } })).channelStatus).toBe('ACTIVE');
  });

  it('por medida: recrea solo las opciones de una medida en la categoría de la mayoría, y las demás medidas no se tocan', async () => {
    const { variantKey } = await import('@/domain/media');
    const variants = [{ sku: 'SP-517-00', measure: 'STD' }, { sku: 'SP-517-50', measure: '0,50' }];
    const [std, half] = variants.map((v) => variantKey(v)!);
    const product = await db.product.create({ data: { accountId, name: 'Subconjunto SP-517', productType: 'Otros', variants: { create: variants.map((v, position) => ({ ...v, position })) } } });
    const make = async (code: string, key: string, plan: number, price: number, categoryId: string, mainOptionId: string | null = null) => {
      const p = await db.publication.create({ data: { productId: product.id, storeId, externalId: code, title: 'Subconjunto', variantKey: key, installments: plan, price, channelStatus: 'ACTIVE', mainOptionId } });
      await db.channelCopy.create({ data: { publicationId: p.id, readAt: new Date(), status: 'ACTIVE', installments: plan, price, categoryId } });
      return p.id;
    };
    // La 0,50 con tres formas de cobro en una categoría; la STD, una sola publicación en otra.
    const halfMain = await make('MLA700', half, 0, 1000, 'MLA458878');
    await make('MLA703', half, 3, 1150, 'MLA458878', halfMain);
    await make('MLA706', half, 6, 1300, 'MLA458878', halfMain);
    const stdOld = await make('MLA710', std, 0, 900, 'MLA458790');
    const family = await db.listingFamily.create({ data: { storeId, productId: product.id, channelFamilyId: 'FAM-517', leadId: halfMain, members: { connect: (await db.publication.findMany({ where: { productId: product.id }, select: { id: true } })).map((x) => ({ id: x.id })) } } });

    // Sin decir la medida, va la de la publicación pedida y la otra no se toca. El producto entero, con medidas en familia, no se recrea.
    const implied = await planRecreate(db, { accountId, publicationId: stdOld, allPlans: true });
    expect(implied.measure?.label).toBe('STD');
    expect(implied.untouched.map((u) => u.measure)).toEqual(['0,50']);
    await expect(planRecreate(db, { accountId, publicationId: stdOld, measure: 'todas', allPlans: true })).rejects.toThrow('se recrea de a una medida. Pasá la medida (STD, 0,50).');
    await expect(planRecreate(db, { accountId, publicationId: stdOld, measure: '1,00', allPlans: true })).rejects.toThrow('El producto no tiene la medida «1,00». Tiene STD, 0,50.');
    // La medida que ya está en la categoría destino no se recrea.
    await expect(planRecreate(db, { accountId, publicationId: halfMain, measure: '0,50', allPlans: true })).rejects.toThrow('Las opciones de 0,50 ya están en esa categoría');

    // El plan de la STD: propone la categoría de la mayoría, y dice qué no toca.
    const plan = await planRecreate(db, { accountId, publicationId: halfMain, measure: 'std', allPlans: true });
    expect(plan).toMatchObject({ measure: { key: std, label: 'STD' }, proposedCategory: 'MLA458878', category: { id: 'MLA458878' }, untouched: [{ measure: '0,50', codes: ['MLA700', 'MLA703', 'MLA706'] }] });
    expect(plan.old.map((o) => o.externalId)).toEqual(['MLA710']);
    expect(plan.toCreate).toEqual([{ plan: 0, label: 'Sin cuotas', price: 900, main: true }]);
    expect(plan.notes[0]).toContain('donde está la mayoría de las opciones activas del producto (3 de 4)');
    expect(plan.notes[1]).toContain('Se recrea solo la medida STD');
    expect(steps).toEqual([]);

    const r = await applyRecreate(db, { accountId, publicationId: halfMain, measure: 'STD', allPlans: true, userId: 'u1' });
    // Se finaliza solo la vieja de la STD.
    expect(r.closed).toEqual(['MLA710']);
    expect(steps.filter((x) => x.startsWith('finalizar'))).toEqual(['finalizar MLA710']);
    for (const code of ['MLA700', 'MLA703', 'MLA706']) expect((await db.publication.findFirstOrThrow({ where: { externalId: code } })).channelStatus).toBe('ACTIVE');
    // La nueva lleva su medida y sigue en la familia de la app.
    const fresh2 = await db.publication.findUniqueOrThrow({ where: { id: r.newMainId } });
    expect(fresh2).toMatchObject({ variantKey: std, familyId: family.id, channelStatus: 'ACTIVE', recreatedFromId: stdOld });
    expect(fresh2.externalId).toBe(r.created[0].externalId);
  });

  it('sin medida elegida en la app, la toma del SKU que tiene cada publicación en el canal: el plan y el choque de categorías la conocen', async () => {
    const { productChannelCategories } = await import('@/lib/channel-category');
    const variants = [{ sku: 'SP-450-00', measure: 'STD' }, { sku: 'SP-450-60', measure: '0,60' }];
    const product = await db.product.create({ data: { accountId, name: 'Subconjunto SP-450', productType: 'Otros', variants: { create: variants.map((v, position) => ({ ...v, position })) } } });
    // Importadas del canal: nadie les eligió la medida, pero su SKU la dice.
    const make = async (code: string, sku: string, plan: number, categoryId: string, mainOptionId: string | null = null) => {
      const p = await db.publication.create({ data: { productId: product.id, storeId, externalId: code, title: 'Subconjunto', installments: plan, price: 1000 + plan, channelStatus: 'ACTIVE', mainOptionId } });
      await db.channelCopy.create({ data: { publicationId: p.id, readAt: new Date(), status: 'ACTIVE', installments: plan, price: 1000 + plan, categoryId, details: { skus: [sku] } } });
      return p.id;
    };
    const stdMain = await make('MLA800', 'SP-450-00', 0, 'MLA458790');
    await make('MLA803', 'SP-450-00', 3, 'MLA458790', stdMain);
    const sixMain = await make('MLA810', 'SP-450-60', 0, 'MLA458878');
    await make('MLA813', 'SP-450-60', 3, 'MLA458878', sixMain);

    const groups = await productChannelCategories(db, { productId: product.id, storeId });
    expect(Object.assign({}, ...groups.map((g) => g.measures))).toEqual({ MLA800: 'STD', MLA803: 'STD', MLA810: '0,60', MLA813: '0,60' });

    const plan = await planRecreate(db, { accountId, publicationId: stdMain, measure: 'STD', categoryId: 'MLA458878', allPlans: true });
    expect(plan.measure?.label).toBe('STD');
    expect(plan.old.map((o) => o.externalId).sort()).toEqual(['MLA800', 'MLA803']);
    expect(plan.untouched).toEqual([{ measure: '0,60', codes: ['MLA810', 'MLA813'] }]);
    // Sin decir la medida, va la de la publicación pedida.
    await expect(planRecreate(db, { accountId, publicationId: sixMain, categoryId: 'MLA458878', allPlans: true })).rejects.toThrow('Las opciones de 0,60 ya están en esa categoría');
    expect(steps).toEqual([]);
  });

  it('una medida suelta se crea de nuevo en la familia de la otra medida y las viejas no se finalizan sin confirmación', async () => {
    const { variantKey } = await import('@/domain/media');
    const variants = [{ sku: 'SP-600-00', measure: 'STD' }, { sku: 'SP-600-50', measure: '0,50' }];
    const [std, half] = variants.map((v) => variantKey(v)!);
    const product = await db.product.create({ data: { accountId, name: 'Subconjunto SP-600', productType: 'Otros', variants: { create: variants.map((v, position) => ({ ...v, position })) } } });
    const make = async (code: string, key: string) => {
      const p = await db.publication.create({ data: { productId: product.id, storeId, externalId: code, title: 'Subconjunto', variantKey: key, installments: 0, price: 900, channelStatus: 'ACTIVE' } });
      await db.channelCopy.create({ data: { publicationId: p.id, readAt: new Date(), status: 'ACTIVE', installments: 0, price: 900, categoryId: 'MLA458878' } });
      return p.id;
    };
    // Las dos en la misma categoría, pero la STD quedó suelta en el canal.
    const halfMain = await make('MLA800', half);
    const stdOld = await make('MLA810', std);
    const base = { accountId, publicationId: stdOld, measure: 'STD', allPlans: true, joinFamilyOfId: halfMain };

    await expect(planRecreate(db, { ...base, joinFamilyOfId: stdOld })).rejects.toThrow('tiene que ser de la otra');
    const plan = await planRecreate(db, base);
    expect(plan.category.id).toBe('MLA458878');
    expect(plan.old.map((o) => o.externalId)).toEqual(['MLA810']);
    expect(plan.notes.join(' ')).toContain('no se finalizan: quedan activas hasta que la persona lo confirme');

    // Sin confirmar: crea la nueva y no finaliza nada.
    const r = await applyRecreate(db, { ...base, userId: 'u1' });
    expect(r).toMatchObject({ joined: true, closed: [], keptOld: ['MLA810'] });
    expect(steps.filter((x) => x.startsWith('finalizar'))).toEqual([]);
    expect((await db.publication.findUniqueOrThrow({ where: { id: stdOld } })).channelStatus).toBe('ACTIVE');
    const created = steps.filter((x) => x.startsWith('crear principal'));
    expect(created).toHaveLength(1);

    // Con la confirmación, pero el canal dice que no quedó en la familia: no finaliza.
    inFamily = false;
    const no = await applyRecreate(db, { ...base, closeOld: true, userId: 'u1' });
    expect(no).toMatchObject({ joined: false, closed: [], keptOld: ['MLA810'] });
    expect(no.warnings.join(' ')).toContain('las viejas no se finalizaron');
    expect(steps.filter((x) => x.startsWith('finalizar'))).toEqual([]);

    // Con la confirmación y en la familia: retoma sin crear de nuevo y finaliza la vieja.
    inFamily = true;
    const yes = await applyRecreate(db, { ...base, closeOld: true, userId: 'u1' });
    expect(yes).toMatchObject({ joined: true, closed: ['MLA810'], keptOld: [] });
    expect(steps.filter((x) => x.startsWith('crear principal'))).toHaveLength(1);
    expect((await db.publication.findUniqueOrThrow({ where: { id: halfMain } })).channelStatus).toBe('ACTIVE');
  });

  it('no recrea sin publicaciones vivas, ni en una categoría que no existe', async () => {
    await expect(planRecreate(db, { accountId, publicationId: fresh, categoryId: 'Cualquiera', allPlans: true })).rejects.toThrow(RecreateError);
    await db.publication.updateMany({ where: { externalId: { not: null } }, data: { channelStatus: 'CLOSED' } });
    await db.channelCopy.updateMany({ data: { status: 'CLOSED' } });
    await expect(planRecreate(db, { accountId, publicationId: fresh, categoryId: 'MLA458878', allPlans: true })).rejects.toThrow('no tiene publicaciones vivas');
  });

  it('avisa cuando el canal cambió la categoría por su cuenta y cuando el producto quedó en dos categorías', async () => {
    expect((await categoryAlerts(db, [oldMain])).size).toBe(0);
    await db.channelCopy.update({ where: { publicationId: oldMain }, data: { categoryId: 'MLA9999' } });
    await db.channelSyncChange.create({ data: { publicationId: oldMain, field: 'category', kind: 'TAKEN', before: 'Kits de Reconstrucción', after: 'Bulones', message: 'Mercado Libre cambió la categoría a Bulones (MLA9999).' } });
    const alert = (await categoryAlerts(db, [three])).get(three)!;
    expect(alert.split).toBe(true);
    expect(alert.text).toContain('cambió por su cuenta la categoría de MLA100');
    expect(alert.text).toContain('2 categorías');
    // Con la última lectura todas en la misma categoría, el aviso desaparece aunque el cambio sea reciente.
    await db.channelCopy.updateMany({ data: { categoryId: 'MLA9999' } });
    expect((await categoryAlerts(db, [three, oldMain])).size).toBe(0);
    // Una finalizada en otra categoría no cuenta, aunque la app la tenga como activa.
    await db.channelCopy.update({ where: { publicationId: nine }, data: { categoryId: 'MLA1', status: 'CLOSED' } });
    expect((await categoryAlerts(db, [three])).size).toBe(0);
  });
});
