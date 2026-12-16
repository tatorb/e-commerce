import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { completeDriveAuthorization, saveDriveCredentials, startDriveAuthorization } from '@/lib/drive';
import { setAsIs } from '@/lib/photo-queue';
import {
  addShootMeasures,
  addStep,
  archiveProtocol,
  createProtocol,
  createShootProduct,
  finishShotPhoto,
  finishShotVideo,
  listProtocols,
  markShotCheck,
  moveStep,
  moveStepInMedia,
  placeAllShotPhotos,
  placeShotPhotos,
  removeIllustration,
  removeStep,
  searchShootProducts,
  setIllustration,
  shootPipelineState,
  shootPlan,
  shootToPipeline,
  startIllustrationUpload,
  startShotUpload,
  undoShotCheck,
  updateStep,
} from '@/lib/shoot';
import { photoKey, variantKey } from '@/domain/media';
import { loadMediaSources } from '@/lib/media';
import { shotsPerStep } from '@/domain/shoot';
import { startFakeGoogle, type FakeGoogle } from './fake-google';

// Registro de productos contra la base de prueba y un Google simulado: los
// protocolos, lo que sube el operario y cómo se suma solo a las publicaciones.
// Datos inventados.

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('Registro de productos', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  let google: FakeGoogle;
  let accountId = '';
  let otherAccountId = '';
  let productId = '';
  // Una con las dos medidas, una que vende solo la 0.50 y otra que vende solo la STD.
  let bothId = '';
  let halfId = '';
  let stdId = '';
  const userId = 'u1';
  const STD = 'sku:AR-1-00 medida:std';
  const HALF = 'sku:AR-1-50 medida:0.50';

  beforeAll(async () => {
    process.env.CHANNEL_TOKEN_KEY = 'clave-de-prueba-para-cifrar';
    process.env.BETTER_AUTH_URL = 'http://app.prueba';
    google = await startFakeGoogle();
    process.env.GOOGLE_AUTH_URL = `${google.url}/auth`;
    process.env.GOOGLE_TOKEN_URL = `${google.url}/token`;
    process.env.GOOGLE_REVOKE_URL = `${google.url}/revoke`;
    process.env.GOOGLE_API_URL = google.url;
  });

  afterAll(async () => {
    await google.close();
    for (const k of ['GOOGLE_AUTH_URL', 'GOOGLE_TOKEN_URL', 'GOOGLE_REVOKE_URL', 'GOOGLE_API_URL', 'BETTER_AUTH_URL']) delete process.env[k];
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe(
      'TRUNCATE product_options, drive_connections, drive_folders, shoot_protocols, photo_step_runs, photo_edits, product_videos, channel_copies, publications, stores, channels, products, accounts, users CASCADE',
    );
    google.files.clear();
    await db.user.create({ data: { id: userId, name: 'Operario de prueba', email: 'operario@prueba.com' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Cuenta de prueba' } })).id;
    otherAccountId = (await db.account.create({ data: { slug: 'otra', name: 'Otra cuenta' } })).id;
    // Cada protocolo es de un tipo de producto de la lista de la cuenta.
    await db.productOption.createMany({ data: ['Aros', 'Juntas', 'Bujía'].map((name) => ({ accountId, kind: 'TYPE' as const, name })) });
    productId = (
      await db.product.create({
        data: {
          accountId,
          name: 'Aros de prueba',
          variants: { create: [{ sku: 'AR-1-00', measure: 'STD', position: 0 }, { sku: 'AR-1-50', measure: '0.50', position: 1 }] },
        },
      })
    ).id;
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    const store = await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA' } });
    const pub = (externalId: string, copy: { photoIds: string[]; variations?: unknown[]; skus?: string[] }) =>
      db.publication.create({
        data: {
          productId,
          storeId: store.id,
          externalId,
          title: `Aros ${externalId}`,
          channelCopy: {
            create: {
              readAt: new Date(),
              status: 'ACTIVE',
              photos: copy.photoIds.map((p) => `https://ml.ejemplo.com/${p}.jpg`),
              photoIds: copy.photoIds,
              variations: (copy.variations ?? []) as object[],
              details: { skus: copy.skus ?? [] },
            },
          },
        },
      });
    bothId = (
      await pub('MLA1110001', {
        photoIds: ['F1', 'F2'],
        variations: [
          { sku: 'AR-1-00', measure: 'STD', photoIds: ['F1', 'F2'] },
          { sku: 'AR-1-50', measure: '0.50', photoIds: ['F1', 'F2'] },
        ],
      })
    ).id;
    halfId = (await pub('MLA1110002', { photoIds: ['G1'], skus: ['AR-1-50'] })).id;
    stdId = (await pub('MLA1110003', { photoIds: ['H1'], skus: ['AR-1-00'] })).id;
    await saveDriveCredentials(db, { clientId: '123-prueba.apps.googleusercontent.com', clientSecret: 'secreto-del-cliente-123' });
    const res = await fetch(await startDriveAuthorization(db, { userId }), { redirect: 'manual' });
    const back = new URL(res.headers.get('location')!);
    await completeDriveAuthorization(db, { state: back.searchParams.get('state')!, code: back.searchParams.get('code')! });
  });

  /** Lo que hace el navegador: sube el archivo entero a la dirección y devuelve su id en el Drive. */
  async function upload(uploadUrl: string, bytes = Buffer.from('pixeles')): Promise<string> {
    const r = await fetch(uploadUrl, { method: 'PUT', body: bytes });
    expect(r.status).toBe(200);
    return ((await r.json()) as { id: string }).id;
  }

  async function shootPhoto(name: string, opts: { stepId?: string | null; variantKey?: string | null } = {}) {
    const uploadUrl = await startShotUpload(db, { accountId, productId, kind: 'PHOTO', file: { name, size: 7, type: 'image/jpeg' }, origin: 'http://app.prueba' });
    const fileId = await upload(uploadUrl);
    return finishShotPhoto(db, { accountId, productId, fileId, userId, stepId: opts.stepId ?? null, variantKey: opts.variantKey ?? null });
  }

  const mediaOf = async (id: string) => (await db.publication.findUniqueOrThrow({ where: { id }, select: { media: true } })).media;

  it('arma protocolos con pasos en orden; los pasos que se sacan y los archivados no se ofrecen', async () => {
    const pid = await createProtocol(db, { accountId, input: { name: 'Aros', description: 'Para aros y juegos', productType: 'Aros' }, userId });
    const a = await addStep(db, { accountId, protocolId: pid, input: { title: 'Frente', kind: 'PHOTO', explanation: 'Sobre fondo blanco' } });
    const b = await addStep(db, { accountId, protocolId: pid, input: { title: 'Perfil', kind: 'PHOTO' } });
    const c = await addStep(db, { accountId, protocolId: pid, input: { title: 'Giro', kind: 'VIDEO' } });
    await moveStep(db, { accountId, stepId: c, by: -1 });
    await updateStep(db, { accountId, stepId: a, input: { title: 'Frente, de cerca', kind: 'PHOTO', explanation: '' } });
    let [p] = await listProtocols(db, accountId);
    expect(p.steps.map((s) => s.title)).toEqual(['Frente, de cerca', 'Giro', 'Perfil']);
    // Arrastrando: el paso queda en el lugar donde se soltó, y un lugar de más es el último.
    await moveStep(db, { accountId, stepId: a, to: 2 });
    expect((await listProtocols(db, accountId))[0].steps.map((s) => s.id)).toEqual([c, b, a]);
    await moveStep(db, { accountId, stepId: b, to: 9 });
    expect((await listProtocols(db, accountId))[0].steps.map((s) => s.id)).toEqual([c, a, b]);
    await moveStep(db, { accountId, stepId: a, to: 0 });
    await moveStep(db, { accountId, stepId: b, to: 2 });
    await moveStep(db, { accountId, stepId: c, to: 1 });
    expect((await listProtocols(db, accountId))[0].steps.map((s) => s.id)).toEqual([a, c, b]);
    await removeStep(db, { accountId, stepId: b });
    [p] = await listProtocols(db, accountId);
    expect(p.steps.map((s) => s.id)).toEqual([a, c]);

    const other = await createProtocol(db, { accountId, input: { name: 'Juntas', productType: 'Juntas' }, userId });
    await archiveProtocol(db, { accountId, protocolId: pid, archived: true });
    expect((await listProtocols(db, accountId)).map((x) => x.id)).toEqual([other]);
    expect((await listProtocols(db, accountId, { archived: true })).map((x) => [x.name, x.archived])).toEqual([
      ['Juntas', false],
      ['Aros', true],
    ]);

    // Lo que no se puede: sin nombre, y tocar lo de otra cuenta.
    await expect(createProtocol(db, { accountId, input: { name: ' ' }, userId })).rejects.toThrow('Poné un nombre.');
    await expect(addStep(db, { accountId: otherAccountId, protocolId: other, input: { title: 'X', kind: 'PHOTO' } })).rejects.toThrow('no es de esta cuenta');
  });

  it('la ilustración va a la carpeta de la cuenta; al cambiarla, la anterior va a la papelera', async () => {
    const pid = await createProtocol(db, { accountId, input: { name: 'Aros', productType: 'Aros' }, userId });
    const step = await addStep(db, { accountId, protocolId: pid, input: { title: 'Frente', kind: 'PHOTO' } });
    await expect(startIllustrationUpload(db, { accountId, stepId: step, file: { name: 'guia.pdf', size: 10 }, origin: 'http://app.prueba' })).rejects.toThrow('JPG, PNG');
    const first = await upload(await startIllustrationUpload(db, { accountId, stepId: step, file: { name: 'frente.png', size: 7 }, origin: 'http://app.prueba' }));
    await setIllustration(db, { accountId, stepId: step, fileId: first });
    const folder = google.files.get(google.files.get(first)!.parents[0])!;
    expect(folder.name).toBe('Protocolos de fotos');
    let [p] = await listProtocols(db, accountId);
    expect(p.steps[0].illustration).toMatchObject({ name: 'frente.png' });
    expect(p.steps[0].illustration!.href).toMatch(new RegExp(`^/api/protocolos/${step}\\?v=\\d+$`));

    const second = await upload(await startIllustrationUpload(db, { accountId, stepId: step, file: { name: 'frente2.jpg', size: 7 }, origin: 'http://app.prueba' }));
    await setIllustration(db, { accountId, stepId: step, fileId: second });
    expect(google.files.get(first)!.trashed).toBe(true);
    await removeIllustration(db, { accountId, stepId: step });
    expect(google.files.get(second)!.trashed).toBe(true);
    [p] = await listProtocols(db, accountId);
    expect(p.steps[0].illustration).toBeNull();
  });

  it('la foto del operario entra a la línea con su paso y su medida, y no se suma hasta estar lista', async () => {
    const pid = await createProtocol(db, { accountId, input: { name: 'Aros', productType: 'Aros' }, userId });
    const front = await addStep(db, { accountId, protocolId: pid, input: { title: 'Frente', kind: 'PHOTO' } });
    const spin = await addStep(db, { accountId, protocolId: pid, input: { title: 'Giro', kind: 'VIDEO' } });
    const editId = await shootPhoto('IMG_1.JPG', { stepId: front, variantKey: HALF });
    const edit = await db.photoEdit.findUniqueOrThrow({ where: { id: editId } });
    expect(edit).toMatchObject({ shot: true, shootStepId: front, variantKey: HALF, variantLabel: '0.50', createdById: userId, placedAt: null });
    expect(google.files.get(edit.originalUrl.replace('drive:', ''))!.data.toString()).toBe('pixeles');
    // Todavía no está corregida: no va a ninguna publicación.
    expect(await placeShotPhotos(db, productId)).toBe(0);
    expect(await mediaOf(bothId)).toBeNull();

    // Lo que no se puede: un paso de video para una foto, una medida que no está en la ficha.
    await expect(shootPhoto('IMG_2.JPG', { stepId: spin })).rejects.toThrow('Ese paso es de un video.');
    await expect(shootPhoto('IMG_3.JPG', { variantKey: 'sku:OTRO' })).rejects.toThrow('ya no está en la ficha');
    await expect(startShotUpload(db, { accountId, productId, kind: 'PHOTO', file: { name: 'nota.txt', size: 7, type: 'text/plain' }, origin: 'x' })).rejects.toThrow('solo fotos');

    const plan = (await shootPlan(db, accountId, productId))!;
    expect(plan.measures.map((m) => m.label)).toEqual(['STD', '0.50']);
    expect(plan.protocols.map((p) => p.steps.length)).toEqual([2]);
    // Se ve el original mientras la Mac no le arma la vista liviana.
    const href = `/api/imagenes/ver?tipo=original&foto=${editId}`;
    expect(plan.shots).toEqual([
      expect.objectContaining({ id: editId, kind: 'PHOTO', stepId: front, variantKey: HALF, variantLabel: '0.50', by: 'Operario de prueba', thumb: href, src: href }),
    ]);
    await db.photoEdit.update({ where: { id: editId }, data: { previewUrl: 'drive:vista-1' } });
    expect((await shootPlan(db, accountId, productId))!.shots[0].src).toBe(`/api/imagenes/ver?tipo=antes&foto=${editId}`);
    expect(await shootPlan(db, otherAccountId, productId)).toBeNull();
  });

  it('lista, se suma una sola vez a cada publicación según su medida', async () => {
    const half = await shootPhoto('IMG_1.JPG', { variantKey: HALF });
    const all = await shootPhoto('IMG_2.JPG');
    await setAsIs(db, { editId: half, asIs: true });
    await setAsIs(db, { editId: all, asIs: true });
    expect(await placeShotPhotos(db, productId)).toBe(2);

    // La de las dos medidas seguía a las del canal: queda con esas y después las nuevas, con su medida.
    // Las del canal traen su orden en cada medida; las nuevas no tienen lugar propio, así que van al final.
    expect(await mediaOf(bothId)).toEqual([
      { kind: 'channel', id: 'F1', url: 'https://ml.ejemplo.com/F1.jpg', positions: { [STD]: 0, [HALF]: 0 } },
      { kind: 'channel', id: 'F2', url: 'https://ml.ejemplo.com/F2.jpg', positions: { [STD]: 1, [HALF]: 1 } },
      { kind: 'edit', editId: half, variants: [HALF] },
      { kind: 'edit', editId: all },
    ]);
    // La que vende solo la 0.50 recibe las dos; la de la STD, solo la de todas.
    expect(await mediaOf(halfId)).toEqual([{ kind: 'channel', id: 'G1', url: 'https://ml.ejemplo.com/G1.jpg' }, { kind: 'edit', editId: half }, { kind: 'edit', editId: all }]);
    expect(await mediaOf(stdId)).toEqual([{ kind: 'channel', id: 'H1', url: 'https://ml.ejemplo.com/H1.jpg' }, { kind: 'edit', editId: all }]);

    // Una sola vez, aunque se vuelva a pasar.
    expect(await placeShotPhotos(db, productId)).toBe(0);
    expect(await placeAllShotPhotos(db, { budgetMs: 5000 })).toEqual({ placed: 0, pending: false });
  });

  it('el orden en multimedia es aparte del orden en que se sacan, y las fotos se suman en ese orden', async () => {
    const pid = await createProtocol(db, { accountId, input: { name: 'Aros', productType: 'Aros' }, userId });
    const box = await addStep(db, { accountId, protocolId: pid, input: { title: 'Caja', kind: 'PHOTO' } });
    const spin = await addStep(db, { accountId, protocolId: pid, input: { title: 'Giro', kind: 'VIDEO' } });
    const front = await addStep(db, { accountId, protocolId: pid, input: { title: 'Frente', kind: 'PHOTO' } });
    let [p] = await listProtocols(db, accountId);
    expect(p.mediaOrder).toEqual([box, front]);
    // En multimedia el frente va primero; se sigue sacando primero la caja.
    await moveStepInMedia(db, { accountId, stepId: front, by: -1 });
    [p] = await listProtocols(db, accountId);
    expect(p.mediaOrder).toEqual([front, box]);
    expect(p.steps.map((s) => s.id)).toEqual([box, spin, front]);
    await moveStepInMedia(db, { accountId, stepId: front, to: 1 });
    expect((await listProtocols(db, accountId))[0].mediaOrder).toEqual([box, front]);
    await moveStepInMedia(db, { accountId, stepId: front, to: 0 });
    await expect(moveStepInMedia(db, { accountId, stepId: spin, by: 1 })).rejects.toThrow('Solo los pasos de foto');
    await expect(moveStepInMedia(db, { accountId: otherAccountId, stepId: front, by: 1 })).rejects.toThrow('no es de esta cuenta');

    const caja = await shootPhoto('IMG_1.JPG', { stepId: box });
    const frontStd = await shootPhoto('IMG_2.JPG', { stepId: front, variantKey: STD });
    const frontHalf = await shootPhoto('IMG_3.JPG', { stepId: front, variantKey: HALF });
    // La caja queda lista antes: se suma al final.
    await setAsIs(db, { editId: caja, asIs: true });
    expect(await placeShotPhotos(db, productId)).toBe(1);
    // Los frentes, después: van antes que la caja, en cada medida.
    await setAsIs(db, { editId: frontStd, asIs: true });
    await setAsIs(db, { editId: frontHalf, asIs: true });
    expect(await placeShotPhotos(db, productId)).toBe(2);
    expect(await mediaOf(bothId)).toEqual([
      { kind: 'channel', id: 'F1', url: 'https://ml.ejemplo.com/F1.jpg', positions: { [STD]: 0, [HALF]: 0 } },
      { kind: 'channel', id: 'F2', url: 'https://ml.ejemplo.com/F2.jpg', positions: { [STD]: 1, [HALF]: 1 } },
      { kind: 'edit', editId: frontStd, variants: [STD], positions: { [STD]: 2 } },
      { kind: 'edit', editId: frontHalf, variants: [HALF], positions: { [HALF]: 2 } },
      { kind: 'edit', editId: caja, positions: { [STD]: 3, [HALF]: 3 } },
    ]);
    expect(await mediaOf(halfId)).toEqual([{ kind: 'channel', id: 'G1', url: 'https://ml.ejemplo.com/G1.jpg' }, { kind: 'edit', editId: frontHalf }, { kind: 'edit', editId: caja }]);
    expect(await mediaOf(stdId)).toEqual([{ kind: 'channel', id: 'H1', url: 'https://ml.ejemplo.com/H1.jpg' }, { kind: 'edit', editId: frontStd }, { kind: 'edit', editId: caja }]);

    // En Organización de multimedia: la biblioteca en ese orden, y las fotos armadas como dice el protocolo.
    const both = await loadMediaSources(db, accountId, bothId);
    expect(both.available.corrected.map((m) => [m.key, m.shot?.step])).toEqual([
      [`corregida:${frontStd}`, 'Frente'],
      [`corregida:${frontHalf}`, 'Frente'],
      [`corregida:${caja}`, 'Caja'],
    ]);
    expect(both.protocol!.map((m) => m.ref)).toEqual([
      { kind: 'edit', editId: frontStd, variants: [STD], positions: { [STD]: 0 } },
      { kind: 'edit', editId: frontHalf, variants: [HALF], positions: { [HALF]: 0 } },
      { kind: 'edit', editId: caja, positions: { [STD]: 1, [HALF]: 1 } },
    ]);
    // La que vende solo la 0.50 no lleva el frente de la STD.
    const half = await loadMediaSources(db, accountId, halfId);
    expect(half.protocol!.map((m) => photoKey(m.ref))).toEqual([`corregida:${frontHalf}`, `corregida:${caja}`]);
    expect(half.protocol!.every((m) => !m.ref.variants && !m.ref.positions)).toBe(true);
  });

  it('respeta lo que ya se eligió, y la tarea de cada hora suma las que quedaron', async () => {
    await db.publication.update({ where: { id: bothId }, data: { media: [{ kind: 'channel', id: 'F2', url: 'https://ml.ejemplo.com/F2.jpg' }] } });
    const std = await shootPhoto('IMG_1.JPG', { variantKey: STD });
    await setAsIs(db, { editId: std, asIs: true });
    expect(await placeAllShotPhotos(db, { budgetMs: 5000 })).toEqual({ placed: 1, pending: false });
    expect(await mediaOf(bothId)).toEqual([
      { kind: 'channel', id: 'F2', url: 'https://ml.ejemplo.com/F2.jpg' },
      { kind: 'edit', editId: std, variants: [STD] },
    ]);
    expect(await mediaOf(halfId)).toBeNull();
  });

  it('el video queda marcado con su medida donde hay varias medidas, y se busca el producto', async () => {
    const pid = await createProtocol(db, { accountId, input: { name: 'Aros', productType: 'Aros' }, userId });
    const spin = await addStep(db, { accountId, protocolId: pid, input: { title: 'Giro', kind: 'VIDEO' } });
    const uploadUrl = await startShotUpload(db, { accountId, productId, kind: 'VIDEO', file: { name: 'giro.mov', size: 7, type: 'video/quicktime' }, origin: 'http://app.prueba' });
    const fileId = await upload(uploadUrl);
    const videoId = await finishShotVideo(db, {
      accountId,
      productId,
      fileId,
      size: 7,
      measure: { width: 3840, height: 2160, durationMs: 12_000 },
      userId,
      stepId: spin,
      variantKey: STD,
    });
    expect(await db.productVideo.findUniqueOrThrow({ where: { id: videoId } })).toMatchObject({ shot: true, shootStepId: spin, variantKey: STD, width: 3840 });
    expect((await shootPlan(db, accountId, productId))!.shots).toEqual([
      expect.objectContaining({ id: videoId, kind: 'VIDEO', thumb: `/api/drive/videos/${videoId}/miniatura`, src: `/api/drive/videos/${videoId}` }),
    ]);
    const marks = async (id: string) => (await db.publication.findUniqueOrThrow({ where: { id }, select: { videoVariants: true } })).videoVariants;
    expect(await marks(bothId)).toEqual({ [videoId]: [STD] });
    expect(await marks(stdId)).toEqual({});

    expect((await searchShootProducts(db, accountId, 'AR-1')).map((p) => [p.name, p.code, p.measures, p.thumb])).toEqual([
      ['Aros de prueba', 'AR-1', 2, 'https://ml.ejemplo.com/F1.jpg'],
    ]);
    expect(await searchShootProducts(db, otherAccountId, 'AR-1')).toEqual([]);
    // Sin buscar, los últimos registrados: todavía ninguna foto.
    expect(await searchShootProducts(db, accountId, '')).toEqual([]);
  });

  it('un paso sin registro se marca Listo por medida, con quién y cuándo, y se deshace', async () => {
    const pid = await createProtocol(db, { accountId, input: { name: 'Aros', productType: 'Aros' }, userId });
    const clean = await addStep(db, { accountId, protocolId: pid, input: { title: 'Limpiar el lugar', kind: 'CHECK' } });
    const front = await addStep(db, { accountId, protocolId: pid, input: { title: 'Frente', kind: 'PHOTO' } });
    expect((await listProtocols(db, accountId))[0].steps.map((s) => s.kind)).toEqual(['CHECK', 'PHOTO']);

    await markShotCheck(db, { accountId, productId, stepId: clean, variantKey: HALF, userId });
    // Marcarlo otra vez no lo repite.
    await markShotCheck(db, { accountId, productId, stepId: clean, variantKey: HALF, userId });
    await markShotCheck(db, { accountId, productId, stepId: clean, variantKey: null, userId: null });
    let plan = (await shootPlan(db, accountId, productId))!;
    const checks = () => plan.shots.filter((s) => s.kind === 'CHECK').map((s) => [s.stepId, s.variantLabel, s.by, s.thumb]);
    expect(checks()).toEqual(
      expect.arrayContaining([
        [clean, '0.50', 'Operario de prueba', null],
        [clean, null, null, null],
      ]),
    );
    expect(checks()).toHaveLength(2);
    // Lo de Todas cuenta para cada medida.
    expect(shotsPerStep(plan.shots, HALF)).toEqual({ [clean]: 2 });
    expect(shotsPerStep(plan.shots, STD)).toEqual({ [clean]: 1 });

    // Deshacer saca solo el de esa misma elección.
    await undoShotCheck(db, { accountId, productId, stepId: clean, variantKey: HALF });
    plan = (await shootPlan(db, accountId, productId))!;
    expect(checks()).toEqual([[clean, null, null, null]]);

    // Lo que no se puede: Listo en un paso de foto, una foto en un paso sin registro, una medida que no está, el paso de otra cuenta.
    await expect(markShotCheck(db, { accountId, productId, stepId: front, variantKey: null, userId })).rejects.toThrow('Ese paso es de una foto.');
    await expect(shootPhoto('IMG_1.JPG', { stepId: clean })).rejects.toThrow('Ese paso es sin registro.');
    await expect(markShotCheck(db, { accountId, productId, stepId: clean, variantKey: 'sku:OTRO', userId })).rejects.toThrow('ya no está en la ficha');
    await expect(markShotCheck(db, { accountId: otherAccountId, productId, stepId: clean, variantKey: null, userId })).rejects.toThrow('no es de esta cuenta');
    await expect(undoShotCheck(db, { accountId: otherAccountId, productId, stepId: clean, variantKey: null })).rejects.toThrow('no es de esta cuenta');
  });

  it('Agregar al pipeline: sin publicación crea una por medida; con publicaciones, agrega las que siguen en el canal', async () => {
    // Un producto sin publicaciones, con dos medidas.
    const bare = (
      await db.product.create({
        data: { accountId, name: 'Juntas de prueba', variants: { create: [{ sku: 'JT-1-00', measure: 'STD', position: 0 }, { sku: 'JT-1-50', measure: '0.50', position: 1 }] } },
      })
    ).id;
    expect(await shootPipelineState(db, accountId, bare)).toEqual({ state: 'none', openId: null });
    const made = await shootToPipeline(db, { accountId, productId: bare, storeId: null, userId });
    expect(made.outcome).toBe('created');
    const family = await db.publication.findMany({ where: { productId: bare }, select: { id: true, familyId: true, variantKey: true, pipelineStatus: true, channelStatus: true } });
    expect(family).toHaveLength(2);
    expect(new Set(family.map((f) => f.familyId)).size).toBe(1);
    expect(family.map((f) => [f.pipelineStatus, f.channelStatus])).toEqual([
      ['IN_PIPELINE', 'UNPUBLISHED'],
      ['IN_PIPELINE', 'UNPUBLISHED'],
    ]);
    expect(await shootPipelineState(db, accountId, bare)).toEqual({ state: 'in', openId: made.publicationId });
    expect(await shootToPipeline(db, { accountId, productId: bare, storeId: null, userId })).toEqual({ publicationId: made.publicationId, outcome: 'already' });

    // Con publicaciones: entran las que siguen en el canal; la finalizada no.
    await db.publication.update({ where: { id: stdId }, data: { channelStatus: 'CLOSED' } });
    expect(await shootPipelineState(db, accountId, productId)).toEqual({ state: 'out', openId: null });
    expect((await shootToPipeline(db, { accountId, productId, storeId: null, userId })).outcome).toBe('added');
    const status = async (id: string) => (await db.publication.findUniqueOrThrow({ where: { id }, select: { pipelineStatus: true } })).pipelineStatus;
    expect([await status(bothId), await status(halfId), await status(stdId)]).toEqual(['IN_PIPELINE', 'IN_PIPELINE', 'UNTOUCHED']);
    expect((await shootPipelineState(db, accountId, productId)).state).toBe('in');

    // Con dos tiendas hay que elegir; la de otra cuenta no vale; el producto de otra cuenta tampoco.
    const channel = await db.channel.findFirstOrThrow();
    await db.store.create({ data: { accountId, channelId: channel.id, name: 'OTRA TIENDA' } });
    const otherStore = await db.store.create({ data: { accountId: otherAccountId, channelId: channel.id, name: 'AJENA' } });
    const second = (await db.product.create({ data: { accountId, name: 'Retén de prueba' } })).id;
    await expect(shootToPipeline(db, { accountId, productId: second, storeId: null, userId })).rejects.toThrow('Elegí en qué tienda');
    await expect(shootToPipeline(db, { accountId, productId: second, storeId: otherStore.id, userId })).rejects.toThrow('Elegí una tienda de esta cuenta.');
    await expect(shootToPipeline(db, { accountId: otherAccountId, productId: second, storeId: null, userId })).rejects.toThrow('no es de esta cuenta');
    expect(await db.publication.count({ where: { productId: second } })).toBe(0);
  });

  it('crea un producto con lo básico y le suma medidas; las sin publicar las suman a su familia', async () => {
    const id = await createShootProduct(db, {
      accountId,
      input: { name: 'Bujía de prueba', partNumber: 'BJ-9001', brand: 'Marca X', productType: 'Bujía', measures: [{ measure: 'Corta', sku: 'BJ-9001-C' }, { measure: '', sku: '' }] },
    });
    const made = await db.product.findUniqueOrThrow({ where: { id }, include: { variants: { orderBy: { position: 'asc' } } } });
    expect(made).toMatchObject({ accountId, name: 'Bujía de prueba', partNumber: 'BJ-9001', brand: 'Marca X', productType: 'Bujía', kind: 'INDIVIDUAL' });
    expect(made.variants.map((v) => [v.measure, v.sku])).toEqual([['Corta', 'BJ-9001-C']]);
    // Un SKU que ya es de otro producto: sería el mismo cargado dos veces.
    await expect(createShootProduct(db, { accountId, input: { name: 'Otra', measures: [{ measure: 'STD', sku: 'ar-1-00' }] } })).rejects.toThrow('El SKU AR-1-00 ya es de «Aros de prueba»');
    await expect(createShootProduct(db, { accountId, input: { name: '' } })).rejects.toThrow('Poné el nombre del producto.');

    // Entra al pipeline sin publicar, con una sola medida; después se le suma otra y se suma a su familia.
    await shootToPipeline(db, { accountId, productId: id, storeId: null, userId });
    expect(await db.publication.count({ where: { productId: id } })).toBe(1);
    expect(await addShootMeasures(db, { accountId, productId: id, input: [{ measure: 'Larga', sku: 'BJ-9001-L' }], userId })).toBe(1);
    const variants = await db.productVariant.findMany({ where: { productId: id }, orderBy: { position: 'asc' } });
    expect(variants.map((v) => [v.measure, v.position])).toEqual([
      ['Corta', 0],
      ['Larga', 1],
    ]);
    const pubs = await db.publication.findMany({ where: { productId: id }, select: { familyId: true, variantKey: true, pipelineStatus: true } });
    expect(pubs).toHaveLength(2);
    expect(new Set(pubs.map((p) => p.familyId)).size).toBe(1);
    // Cada publicación vende una medida distinta.
    expect(pubs.map((p) => p.variantKey).sort()).toEqual(variants.map((v) => variantKey(v)).sort());
    expect(pubs.every((p) => p.pipelineStatus === 'IN_PIPELINE')).toBe(true);

    // Lo que no se puede: repetir una medida, una línea sin nombre, nada, ni el producto de otra cuenta.
    await expect(addShootMeasures(db, { accountId, productId: id, input: [{ measure: 'larga', sku: '' }], userId })).rejects.toThrow('La medida larga ya está.');
    await expect(addShootMeasures(db, { accountId, productId: id, input: [{ measure: '', sku: 'X' }], userId })).rejects.toThrow('Cada medida necesita su nombre');
    await expect(addShootMeasures(db, { accountId, productId: id, input: [{ measure: '', sku: '' }], userId })).rejects.toThrow('Cargá al menos una medida.');
    await expect(addShootMeasures(db, { accountId: otherAccountId, productId: id, input: [{ measure: 'XL', sku: '' }], userId })).rejects.toThrow('no es de esta cuenta');

    // A un producto publicado se le suma la medida, sin crear publicaciones.
    const before = await db.publication.count({ where: { productId } });
    expect(await addShootMeasures(db, { accountId, productId, input: [{ measure: '1.00', sku: 'AR-1-100' }], userId })).toBe(1);
    expect(await db.publication.count({ where: { productId } })).toBe(before);
  });
});
