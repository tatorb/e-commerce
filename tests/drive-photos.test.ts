import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { completeDriveAuthorization, ensureFolder, photoFolder, saveDriveCredentials, startDriveAuthorization, withDriveToken } from '@/lib/drive';
import { addUploadedProductFile } from '@/lib/files';
import { deleteVercelBatch, moveBatch, vercelLeft } from '@/lib/move-to-drive';
import { outputTransfers, photoOwner, runOutputs, syncCorrected } from '@/lib/photo-files';
import { addDriveOriginal, addUploadedOriginals, syncOriginals } from '@/lib/photos';
import { approveStep, archivePhoto, claimNext, redoStep } from '@/lib/photo-queue';
import { createWorkerKey, verifyWorkerRequest } from '@/lib/image-worker';
import { readStored, removeStored } from '@/lib/stored-files';
import { copyPhotosToProduct, movePhotosToProduct } from '@/lib/photo-copy';
import { comboPhotoPlan } from '@/lib/combo-photos';
import { loadMediaSources } from '@/lib/media';
import { LAST_PHOTO_STEP } from '@/domain/photo-steps';
import { addStep, listProtocols, placeShotPhotosQuietly, refreshComboPhotos, shootPlan } from '@/lib/shoot';
import { startFakeGoogle, type FakeGoogle } from './fake-google';

// Las fotos y los archivos del fabricante en el Drive del estudio, contra un
// Google simulado, y el pase desde el depósito de Vercel simulado. Datos de
// prueba.

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('fotos y archivos en el Drive', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  let google: FakeGoogle;
  let vercel: http.Server;
  let vercelBase = '';
  // El depósito de Vercel simulado: dirección → contenido.
  const blobs = new Map<string, Buffer>();
  let accountId = '';
  let productId = '';
  const userId = 'u1';

  beforeAll(async () => {
    process.env.CHANNEL_TOKEN_KEY = 'clave-de-prueba-para-cifrar';
    process.env.BETTER_AUTH_URL = 'http://app.prueba';
    google = await startFakeGoogle();
    process.env.GOOGLE_AUTH_URL = `${google.url}/auth`;
    process.env.GOOGLE_TOKEN_URL = `${google.url}/token`;
    process.env.GOOGLE_REVOKE_URL = `${google.url}/revoke`;
    process.env.GOOGLE_API_URL = google.url;
    vercel = http.createServer((req, res) => {
      const u = new URL(req.url!, 'http://x');
      if (req.method === 'GET' && u.pathname.startsWith('/files/')) {
        const b = blobs.get(`${vercelBase}${u.pathname}`);
        res.writeHead(b ? 200 : 404);
        return res.end(b ?? '');
      }
      // La lista del depósito.
      if (req.method === 'GET' && u.searchParams.has('limit')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        const all = [...blobs.keys()].map((k) => ({ url: k, downloadUrl: k, pathname: k.split('/files/')[1], size: blobs.get(k)!.length, uploadedAt: new Date().toISOString() }));
        return res.end(JSON.stringify({ blobs: all.slice(0, Number(u.searchParams.get('limit'))), hasMore: all.length > Number(u.searchParams.get('limit')) }));
      }
      if (req.method === 'POST' && u.pathname === '/delete') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          for (const k of JSON.parse(body).urls) blobs.delete(k);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => vercel.listen(0, '127.0.0.1', r));
    vercelBase = `http://127.0.0.1:${(vercel.address() as AddressInfo).port}`;
    process.env.VERCEL_BLOB_API_URL = vercelBase;
    process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_prueba_secretoinventado';
    process.env.BLOB_TEST_URL_PREFIX = `${vercelBase}/files/`;
  });

  afterAll(async () => {
    await google.close();
    vercel.close();
    for (const k of ['GOOGLE_AUTH_URL', 'GOOGLE_TOKEN_URL', 'GOOGLE_REVOKE_URL', 'GOOGLE_API_URL', 'BETTER_AUTH_URL', 'VERCEL_BLOB_API_URL', 'BLOB_READ_WRITE_TOKEN', 'BLOB_TEST_URL_PREFIX']) {
      delete process.env[k];
    }
    await db.$disconnect();
  });

  beforeEach(async () => {
    await db.$executeRawUnsafe(
      'TRUNCATE drive_connections, drive_folders, photo_step_runs, photo_edits, photo_uploads, product_files, image_workers, shoot_protocols, products, accounts, users CASCADE',
    );
    google.files.clear();
    blobs.clear();
    await db.user.create({ data: { id: userId, name: 'Juani', email: 'juani@prueba.com' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Cuenta de prueba' } })).id;
    productId = (await db.product.create({ data: { accountId, name: 'Kit de pistones', productType: 'Pistón' } })).id;
    await saveDriveCredentials(db, { clientId: '123-prueba.apps.googleusercontent.com', clientSecret: 'secreto-del-cliente-123' });
    const res = await fetch(await startDriveAuthorization(db, { userId }), { redirect: 'manual' });
    const back = new URL(res.headers.get('location')!);
    await completeDriveAuthorization(db, { state: back.searchParams.get('state')!, code: back.searchParams.get('code')! });
  });

  const folder = (which: 'originales' | 'corregidas' | 'trabajo') =>
    withDriveToken(db, async (token, email) => {
      const owner = await photoOwner(db, productId);
      return ensureFolder(db, token, email, photoFolder(owner.account, owner.product, which));
    });
  const namesIn = (folderId: string) => [...google.files.values()].filter((f) => f.parents.includes(folderId) && !f.trashed).map((f) => f.name).sort();

  /** Lo que haría el trabajador: toma el paso, sube cada archivo de una vez y devuelve lo que encontró la app. */
  async function workerUploads(runId: string, editName = 'IMG_1.HEIC') {
    const subidas = await withDriveToken(db, async (token, email) =>
      outputTransfers(db, token, email, { owner: await photoOwner(db, productId), runId, originalName: editName, kinds: ['vista', 'png', 'jpg'] }),
    );
    for (const t of Object.values(subidas)) {
      const r = await fetch(t!.url, { method: t!.metodo, headers: t!.encabezados, body: Buffer.from('pixeles') });
      expect(r.status).toBe(200);
    }
    return withDriveToken(db, (token) => runOutputs(token, runId));
  }

  // Una imagen JPG mínima, con su tamaño en el encabezado, y relleno hasta el peso pedido.
  const jpg = (bytes: number, width = 1200, height = 900) => {
    const head = Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 255, width >> 8, width & 255, 0x03]);
    return Buffer.concat([head, Buffer.alloc(Math.max(0, bytes - head.length), 7)]);
  };
  const png = () => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 3, 32, 0, 0, 2, 88]), Buffer.alloc(100, 1)]);

  it('subir una foto por un link de un solo uso: queda como foto del producto, lista para elegir, y el link no sirve dos veces', async () => {
    const { createPhotoUpload, receivePhotoUpload, photoUploadState, discardUploadedPhoto, imageSize } = await import('@/lib/photo-upload');
    const channel = await db.channel.upsert({ where: { kind: 'MERCADOLIBRE' }, update: {}, create: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    const store = await db.store.create({ data: { accountId, channelId: channel.id, name: 'Tienda' } });
    const pub = (await db.publication.create({ data: { productId, storeId: store.id, title: 'Publicación', channelStatus: 'UNPUBLISHED' } })).id;
    expect(imageSize(jpg(200))).toEqual({ width: 1200, height: 900, type: 'image/jpeg' });
    expect(imageSize(png())).toEqual({ width: 800, height: 600, type: 'image/png' });
    expect(imageSize(Buffer.from('no es una imagen'))).toBeNull();

    await expect(createPhotoUpload(db, { accountId, publicationId: pub, fileName: 'catalogo.pdf', userId })).rejects.toThrow('.jpg, .jpeg o .png');
    await expect(createPhotoUpload(db, { accountId, publicationId: pub, fileName: 'a.jpg', step: 'No existe', userId })).rejects.toThrow('No hay un paso');
    const now = new Date();
    const made = await createPhotoUpload(db, { accountId, publicationId: pub, fileName: 'Portada catálogo.jpg', userId, now });
    expect(made.expiresAt.getTime() - now.getTime()).toBe(30 * 60_000);
    // Del link se guarda solo su huella.
    expect(JSON.stringify(await db.photoUpload.findMany())).not.toContain(made.token);
    expect((await photoUploadState(db, { accountId, uploadId: made.id })).state).toBe('esperando');

    // Lo que no es una imagen, o no es JPG ni PNG, no entra, y el link sigue sirviendo.
    await expect(receivePhotoUpload(db, { token: made.token, type: 'application/pdf', range: null, data: jpg(200) })).rejects.toThrow('JPG o PNG');
    await expect(receivePhotoUpload(db, { token: made.token, type: 'image/jpeg', range: null, data: Buffer.from('no es una imagen') })).rejects.toThrow('no es una imagen JPG o PNG válida');
    await expect(receivePhotoUpload(db, { token: 'otro-link', type: 'image/jpeg', range: null, data: jpg(200) })).rejects.toThrow('no existe');

    const r = await receivePhotoUpload(db, { token: made.token, type: 'image/jpeg', range: null, data: jpg(5000) });
    expect(r).toMatchObject({ done: true, received: 5000, total: 5000, photo: { size: 5000, width: 1200, height: 900, step: false } });
    const edit = await db.photoEdit.findUniqueOrThrow({ where: { id: r.photo!.id } });
    expect(edit).toMatchObject({ productId, asIs: true, originalName: 'Portada catálogo.jpg', originalSize: 5000, shootStepId: null, width: 1200, height: 900 });
    // Está en Originales del producto, en el Drive.
    expect(namesIn(await folder('originales'))).toEqual(['Portada catálogo.jpg']);
    // Y aparece entre las fotos listas para elegir en la publicación, con su clave.
    const sources = await loadMediaSources(db, accountId, pub);
    expect(JSON.stringify(sources)).toContain(edit.id);
    expect(r.photo!.key).toBe(`corregida:${edit.id}`);
    expect(await photoUploadState(db, { accountId, uploadId: made.id })).toMatchObject({ state: 'llegó', size: 5000, photoEditId: edit.id });
    // Un solo uso.
    await expect(receivePhotoUpload(db, { token: made.token, type: 'image/jpeg', range: null, data: jpg(200) })).rejects.toThrow('ya se usó');
    expect(await db.photoEdit.count({ where: { productId } })).toBe(1);

    // Vencido, no sirve.
    const old = await createPhotoUpload(db, { accountId, publicationId: pub, fileName: 'tarde.png', userId, now: new Date(Date.now() - 31 * 60_000) });
    await expect(receivePhotoUpload(db, { token: old.token, type: 'image/png', range: null, data: png() })).rejects.toThrow('venció');
    expect((await photoUploadState(db, { accountId, uploadId: old.id })).state).toBe('vencida');

    // La de prueba se saca: sale del producto y su archivo va a la papelera.
    expect(await discardUploadedPhoto(db, { accountId, uploadId: made.id })).toEqual({ removed: true, key: `corregida:${edit.id}` });
    expect((await db.photoEdit.findUniqueOrThrow({ where: { id: edit.id } })).archivedAt).not.toBeNull();
    expect(namesIn(await folder('originales'))).toEqual([]);
    expect(JSON.stringify(await loadMediaSources(db, accountId, pub))).not.toContain(edit.id);
  });

  it('create_photo_upload con varias fotos: un link por foto, respuesta corta, el estado de todas y descartarlas juntas', async () => {
    process.env.DATABASE_URL ??= url;
    const { PHOTO_UPLOAD_TOOLS } = await import('@/lib/mcp/photo-upload-tools');
    const { receivePhotoUpload } = await import('@/lib/photo-upload');
    const tool = PHOTO_UPLOAD_TOOLS.find((t) => t.name === 'create_photo_upload')!;
    const ctx = { db, userId, access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const run = async (args: Record<string, unknown>): Promise<any> => tool.run(ctx as never, tool.input.parse(args));
    const channel = await db.channel.upsert({ where: { kind: 'MERCADOLIBRE' }, update: {}, create: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    const store = await db.store.create({ data: { accountId, channelId: channel.id, name: 'Tienda' } });
    const pub = (await db.publication.create({ data: { productId, storeId: store.id, title: 'Publicación', channelStatus: 'UNPUBLISHED' } })).id;

    // Si un nombre está mal, no se pide ninguno.
    await expect(run({ cuenta: 'prueba', publicacion: pub, fotos: [{ nombre: 'uno.jpg' }, { nombre: 'dos.pdf' }] })).rejects.toThrow('.jpg, .jpeg o .png');
    expect(await db.photoUpload.count()).toBe(0);
    await expect(run({ cuenta: 'prueba', publicacion: pub, nombre: 'a.jpg', fotos: [{ nombre: 'b.jpg' }] })).rejects.toThrow('no los dos');

    const asked = await run({ cuenta: 'prueba', publicacion: pub, fotos: [{ nombre: 'prueba 1.jpg' }, { nombre: 'prueba 2.jpg' }, { nombre: 'prueba 3.png' }] });
    expect(asked.fotos.map((f: { nombre: string }) => f.nombre)).toEqual(['prueba 1.jpg', 'prueba 2.jpg', 'prueba 3.png']);
    for (const f of asked.fotos) {
      expect(f.url_de_subida).toMatch(/^https:\/\/app\.ejemplo\.com\/api\/fotos\/subida\/[\w-]{40,}$/);
      expect(f.subida).toBeTruthy();
    }
    // Corta: sin el texto para la consola, salvo que se pida. También con una sola foto.
    expect(JSON.stringify(asked)).not.toContain('para_pegar_en_la_consola');
    expect(JSON.stringify(asked).length).toBeLessThan(1500);
    const single = await run({ cuenta: 'prueba', publicacion: pub, nombre: 'sola.jpg' });
    expect(single).not.toHaveProperty('para_pegar_en_la_consola');
    expect((await run({ cuenta: 'prueba', publicacion: pub, nombre: 'con script.jpg', con_script: true })).para_pegar_en_la_consola).toContain("method: 'PUT'");
    expect((await run({ cuenta: 'prueba', publicacion: pub, fotos: [{ nombre: 'x.jpg' }], con_script: 'true' })).fotos[0].para_pegar_en_la_consola).toContain('fetch(url');

    // Llegan dos de las tres.
    const ids = asked.fotos.map((f: { subida: string }) => f.subida) as string[];
    const token = (f: { url_de_subida: string }) => f.url_de_subida.split('/').pop()!;
    await receivePhotoUpload(db, { token: token(asked.fotos[0]), type: 'image/jpeg', range: null, data: jpg(3000) });
    await receivePhotoUpload(db, { token: token(asked.fotos[2]), type: 'image/png', range: null, data: png() });
    const seen = await run({ cuenta: 'prueba', subidas: [...ids, 'no-existe'] });
    expect(seen).toMatchObject({ llegaron: 2, de: 4 });
    expect(seen.subidas.map((r: { estado: string }) => r.estado)).toEqual(['llegó', 'esperando', 'llegó', 'no existe']);
    expect(seen.subidas[0]).toMatchObject({ nombre: 'prueba 1.jpg', llego: true, tamano_bytes: 3000, clave: expect.stringMatching(/^corregida:/) });
    // La lista también puede llegar escrita como texto.
    expect((await run({ cuenta: 'prueba', subidas: JSON.stringify(ids) })).de).toBe(3);

    // Descartar las de prueba: primero la vista previa, después con confirmar.
    const preview = await run({ cuenta: 'prueba', subidas: ids, descartar: true });
    expect(preview).toMatchObject({ vista_previa: true, sin_foto_para_sacar: 1 });
    expect(preview.se_sacan).toHaveLength(2);
    expect(await db.photoEdit.count({ where: { productId, archivedAt: null } })).toBe(2);
    const gone = await run({ cuenta: 'prueba', subidas: ids, descartar: true, confirmar: true });
    expect(gone).toMatchObject({ descartadas: 2, de: 3 });
    expect(await db.photoEdit.count({ where: { productId, archivedAt: null } })).toBe(0);
    expect(namesIn(await folder('originales'))).toEqual([]);
  });

  it('una foto de más de 4 MB llega en partes, con su paso del protocolo marcado', async () => {
    const { createPhotoUpload, receivePhotoUpload, photoUploadState, UPLOAD_PART_BYTES } = await import('@/lib/photo-upload');
    const channel = await db.channel.upsert({ where: { kind: 'MERCADOLIBRE' }, update: {}, create: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    const store = await db.store.create({ data: { accountId, channelId: channel.id, name: 'Tienda' } });
    const pub = (await db.publication.create({ data: { productId, storeId: store.id, title: 'Publicación', channelStatus: 'UNPUBLISHED' } })).id;
    const protocol = await db.shootProtocol.create({ data: { accountId, name: 'Pistones', productType: 'Pistón' } });
    const stepId = (await db.shootStep.create({ data: { protocolId: protocol.id, title: 'Portada', position: 0, mediaPosition: 0 } })).id;
    const made = await createPhotoUpload(db, { accountId, publicationId: pub, fileName: 'grande.jpg', step: 'portada', userId });
    expect(made.step).toBe('Portada');
    const total = 6 * 1024 * 1024;
    const data = jpg(total);
    // Entera no entra: cada pedido trae hasta 4 MB.
    await expect(receivePhotoUpload(db, { token: made.token, type: 'image/jpeg', range: null, data })).rejects.toThrow('hasta 4 MB');
    await expect(receivePhotoUpload(db, { token: made.token, type: 'image/jpeg', range: `bytes 0-${UPLOAD_PART_BYTES - 1}/${11 * 1024 * 1024}`, data: data.subarray(0, UPLOAD_PART_BYTES) })).rejects.toThrow('más de 10 MB');
    const first = await receivePhotoUpload(db, { token: made.token, type: 'image/jpeg', range: `bytes 0-${UPLOAD_PART_BYTES - 1}/${total}`, data: data.subarray(0, UPLOAD_PART_BYTES) });
    expect(first).toEqual({ done: false, received: UPLOAD_PART_BYTES, total });
    expect(await photoUploadState(db, { accountId, uploadId: made.id })).toMatchObject({ state: 'en_partes', received: UPLOAD_PART_BYTES, total });
    // Una parte fuera de lugar no entra.
    await expect(receivePhotoUpload(db, { token: made.token, type: 'image/jpeg', range: `bytes 0-9/${total}`, data: data.subarray(0, 10) })).rejects.toThrow('Se esperaba la parte');
    const last = await receivePhotoUpload(db, { token: made.token, type: 'image/jpeg', range: `bytes ${UPLOAD_PART_BYTES}-${total - 1}/${total}`, data: data.subarray(UPLOAD_PART_BYTES) });
    expect(last).toMatchObject({ done: true, photo: { size: total, step: true, width: 1200, height: 900 } });
    expect(await db.photoEdit.findUniqueOrThrow({ where: { id: last.photo!.id } })).toMatchObject({ shootStepId: stepId, asIs: true, originalSize: total });
    const file = [...google.files.values()].find((f) => f.name === 'grande.jpg')!;
    expect(file.data.length).toBe(total);
    expect(file.data.equals(data)).toBe(true);
  });

  it('el trabajador sube al Drive sin la llave, y la app encuentra cada archivo de su intento', async () => {
    const edit = await addDriveOriginal(db, { productId, file: { id: 'orig1', name: 'IMG_1.HEIC', size: 10 }, userId });
    const run = await db.photoStepRun.findFirstOrThrow({ where: { editId: edit.id } });
    const found = await workerUploads(run.id);
    expect(Object.keys(found).sort()).toEqual(['jpg', 'png', 'vista']);
    const vista = google.files.get(found.vista!.replace('drive:', ''))!;
    expect(vista.name).toBe(`IMG_1 · vista · ${run.id.slice(-6)}.jpg`);
    expect(vista.parents).toEqual([await folder('trabajo')]);
    // Si el intento se repitió, vale el último y el anterior va a la papelera.
    const again = await workerUploads(run.id);
    expect(again.vista).not.toBe(found.vista);
    expect(google.files.get(found.vista!.replace('drive:', ''))!.trashed).toBe(true);
  });

  it('las finales aprobadas quedan en Corregidas con el nombre del original, y salen si se rehace o se saca la foto', async () => {
    const key = await createWorkerKey(db, userId);
    const workerId = (await verifyWorkerRequest(db, `Bearer ${key}`))!.workerId;
    const edit = await addDriveOriginal(db, { productId, file: { id: 'orig1', name: 'IMG_1.HEIC', size: 10 }, userId });
    const claimed = await claimNext(db, workerId);
    const found = await workerUploads(claimed!.runId);
    await db.photoStepRun.update({ where: { id: claimed!.runId }, data: { status: 'REVIEW', previewUrl: found.vista, pngUrl: found.png, jpgUrl: found.jpg } });
    // Algo copiado a Corregidas desde la Mac no se toca.
    const corrected = await folder('corregidas');
    google.addFile({ name: 'retocada a mano.jpg', mimeType: 'image/jpeg', parents: [corrected] });

    await approveStep(db, { runId: claimed!.runId, userId });
    await syncCorrected(db, productId);
    expect(namesIn(corrected)).toEqual(['IMG_1.jpg', 'IMG_1.png', 'retocada a mano.jpg']);

    await redoStep(db, { runId: claimed!.runId, userId, request: null });
    await syncCorrected(db, productId);
    expect(namesIn(corrected)).toEqual(['retocada a mano.jpg']);
    expect(namesIn(await folder('trabajo'))).toContain('IMG_1.jpg');

    await archivePhoto(db, edit.id);
    await syncCorrected(db, productId);
    expect(namesIn(corrected)).toEqual(['retocada a mano.jpg']);
  });

  it('los originales subidos se anotan solo si están en la carpeta del producto', async () => {
    const originals = await folder('originales');
    const ok = google.addFile({ name: 'IMG_2.jpg', mimeType: 'image/jpeg', parents: [originals], data: Buffer.alloc(100) });
    const elsewhere = google.addFile({ name: 'IMG_3.jpg', mimeType: 'image/jpeg', parents: ['root'], data: Buffer.alloc(100) });
    const r = await addUploadedOriginals(db, { accountId, productId, fileIds: [ok.id, elsewhere.id], userId });
    expect(r).toEqual({ added: 1, problems: ['Una foto no quedó en la carpeta del producto. Probá de nuevo.'] });
    const edit = await db.photoEdit.findFirstOrThrow({ include: { runs: true } });
    expect(edit).toMatchObject({ originalUrl: `drive:${ok.id}`, originalName: 'IMG_2.jpg', originalType: 'image/jpeg', originalSize: 100, createdById: userId });
    expect(edit.runs.map((x) => x.status)).toEqual(['QUEUED']);
  });

  it('una foto ya editada del Drive entra a la línea con su paso: por el nombre al leer Originales, o por su id con la herramienta', async () => {
    const { addPhotoFromDrive, marksFromName, driveFileId } = await import('@/lib/photo-drive');
    const channel = await db.channel.upsert({ where: { kind: 'MERCADOLIBRE' }, update: {}, create: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    const store = await db.store.create({ data: { accountId, channelId: channel.id, name: 'Tienda' } });
    const pub = (await db.publication.create({ data: { productId, storeId: store.id, title: 'Publicación', channelStatus: 'UNPUBLISHED' } })).id;
    const protocol = await db.shootProtocol.create({ data: { accountId, name: 'Pistones', productType: 'Pistón' } });
    const kit = (await db.shootStep.create({ data: { protocolId: protocol.id, title: 'Kit completo', position: 0, mediaPosition: 0 } })).id;
    const side = (await db.shootStep.create({ data: { protocolId: protocol.id, title: 'De costado', position: 1, mediaPosition: 1 } })).id;
    const steps = [{ id: kit, title: 'Kit completo' }, { id: side, title: 'De costado' }];
    // El nombre que arma Registro de productos: producto, medida, paso y fecha.
    expect(marksFromName('WKU-7008 · Kit completo · 2026-12-20 10.30.00.jpg', steps, []).step?.id).toBe(kit);
    expect(marksFromName('WKU-7008 · STD · de costado · 2026-12-20 10.30.00.jpg', steps, [{ key: 'k-std', label: 'STD' }])).toMatchObject({ step: { id: side }, measure: { key: 'k-std' } });
    // El producto no se toma como paso, y un nombre cualquiera no marca nada.
    expect(marksFromName('Kit completo · 2026-12-20.jpg', steps, []).step).toBeNull();
    expect(marksFromName('IMG_1234.jpg', steps, [])).toEqual({ step: null, measure: null });
    expect(driveFileId('https://drive.google.com/file/d/12hbL2BAXL15fjEggaIQygzgtdfz2Y-wG/view?usp=sharing')).toBe('12hbL2BAXL15fjEggaIQygzgtdfz2Y-wG');
    expect(driveFileId('12hbL2BAXL15fjEggaIQygzgtdfz2Y-wG')).toBe('12hbL2BAXL15fjEggaIQygzgtdfz2Y-wG');
    expect(driveFileId('no es un id')).toBeNull();

    // 1. Copiada a Originales con el nombre del protocolo: al leer la carpeta entra con su paso.
    const originals = await folder('originales');
    google.addFile({ name: 'Kit de pistones · Kit completo · 2026-12-20 10.30.00.jpg', mimeType: 'image/jpeg', parents: [originals], data: Buffer.alloc(80) });
    google.addFile({ name: 'suelta.jpg', mimeType: 'image/jpeg', parents: [originals], data: Buffer.alloc(80) });
    expect((await syncOriginals(db, { accountId, productId })).added).toBe(2);
    const first = await db.photoEdit.findFirstOrThrow({ where: { originalName: { startsWith: 'Kit de pistones' } } });
    expect(first).toMatchObject({ shootStepId: kit, asIs: false });
    expect((await db.photoEdit.findFirstOrThrow({ where: { originalName: 'suelta.jpg' } })).shootStepId).toBeNull();

    // 2. Un archivo que está en otra carpeta del Drive, por su id: se copia a Originales, queda tal cual y con su paso.
    const elsewhere = google.addFile({ name: 'master final.jpg', mimeType: 'image/jpeg', parents: ['otra-carpeta'], data: Buffer.alloc(120) });
    await expect(addPhotoFromDrive(db, { accountId, publicationId: pub, fileRef: elsewhere.id, step: 'No existe', asIs: true, userId })).rejects.toThrow('No hay un paso');
    await expect(addPhotoFromDrive(db, { accountId, publicationId: pub, fileRef: 'archivo-que-no-existe-123', step: 'Kit completo', asIs: true, userId })).rejects.toThrow('No se encontró ese archivo');
    const r = await addPhotoFromDrive(db, { accountId, publicationId: pub, fileRef: elsewhere.id, step: 'kit completo', asIs: true, userId, now: new Date('2026-12-21T15:00:00Z') });
    expect(r).toMatchObject({ step: 'Kit completo', asIs: true, copied: true, already: false, name: 'Kit de pistones · Kit completo · 2026-12-21 15.00.00.jpg' });
    // El archivo de origen sigue donde estaba.
    expect(google.files.get(elsewhere.id)).toMatchObject({ trashed: false, parents: ['otra-carpeta'] });
    expect(namesIn(originals)).toContain('Kit de pistones · Kit completo · 2026-12-21 15.00.00.jpg');
    const added = await db.photoEdit.findUniqueOrThrow({ where: { id: r.editId } });
    expect(added).toMatchObject({ productId, asIs: true, shootStepId: kit });
    // Ese paso ya tenía una foto: la nueva pasa adelante, y la anterior sigue ahí.
    expect(r.replaces).toEqual([{ editId: first.id, name: first.originalName }]);
    const order = await db.photoEdit.findMany({ where: { productId, shootStepId: kit, archivedAt: null }, orderBy: [{ position: 'asc' }, { createdAt: 'asc' }], select: { id: true } });
    expect(order.map((o) => o.id)).toEqual([added.id, first.id]);
    // Lista para elegir en la publicación.
    expect(JSON.stringify(await loadMediaSources(db, accountId, pub))).toContain(added.id);

    // 3. Uno que ya está en Originales, sin paso en el nombre: se le marca el pedido, sin copiarlo, y no entra dos veces.
    const loose = [...google.files.values()].find((f) => f.name === 'suelta.jpg')!;
    const again = await addPhotoFromDrive(db, { accountId, publicationId: pub, fileRef: loose.id, step: side, asIs: false, userId });
    expect(again).toMatchObject({ step: 'De costado', asIs: false, copied: false, already: true, replaces: [] });
    expect(await db.photoEdit.count({ where: { productId } })).toBe(3);
  });

  it('las fotos copiadas a Originales desde la Mac entran a la línea, una sola vez', async () => {
    const originals = await folder('originales');
    google.addFile({ name: 'desde la mac.HEIC', mimeType: 'image/heif', parents: [originals], data: Buffer.alloc(50) });
    google.addFile({ name: 'notas.txt', mimeType: 'text/plain', parents: [originals] });
    const first = await syncOriginals(db, { accountId, productId });
    expect(first).toMatchObject({ added: 1, skipped: ['notas.txt: solo fotos JPG, PNG, HEIC o TIFF.'] });
    expect(first.folderUrl).toMatch(/^https:\/\/drive\.google\.com\/drive\/folders\//);
    const edit = await db.photoEdit.findFirstOrThrow();
    expect(edit).toMatchObject({ originalName: 'desde la mac.HEIC', originalType: 'image/heic', createdById: null });
    // Sacada de la lista, no vuelve a entrar.
    await archivePhoto(db, edit.id);
    expect((await syncOriginals(db, { accountId, productId })).added).toBe(0);
    await expect(syncOriginals(db, { accountId: 'otra', productId })).rejects.toThrow('no es de esta cuenta');
  });

  it('las fotos de detalle se copian a otro producto con su paso, sin las propias de cada uno, y las mal ubicadas se pasan', async () => {
    const channel = await db.channel.upsert({ where: { kind: 'MERCADOLIBRE' }, update: {}, create: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    const store = await db.store.create({ data: { accountId, channelId: channel.id, name: 'Tienda' } });
    const protocol = await db.shootProtocol.create({ data: { accountId, name: 'Subconjuntos' } });
    const step = async (title: string, mediaPosition: number) => (await db.shootStep.create({ data: { protocolId: protocol.id, title, position: mediaPosition, mediaPosition } })).id;
    const steps = { combo: await step('Combo completo', 0), arriba: await step('Pistón desde arriba', 1), cajas: await step('Cajas del lado de la etiqueta', 2), aros: await step('Aros', 3) };
    const comboId = (await db.product.create({ data: { accountId, name: 'Combo de 4', productType: 'Pistón' } })).id;
    const oldId = (await db.product.create({ data: { accountId, name: 'Individual viejo', productType: 'Pistón' } })).id;
    const pub = async (id: string) => (await db.publication.create({ data: { productId: id, storeId: store.id, title: 'Publicación', channelStatus: 'UNPUBLISHED' } })).id;
    const [boxPub, comboPub, oldPub] = [await pub(productId), await pub(comboId), await pub(oldId)];
    const shot = async (product: string, name: string, shootStepId: string | null) => {
      const owner = await photoOwner(db, product);
      const parent = await withDriveToken(db, (token, email) => ensureFolder(db, token, email, photoFolder(owner.account, owner.product, 'originales')));
      const file = google.addFile({ name, mimeType: 'image/jpeg', parents: [parent], data: Buffer.from(name) });
      return (await addDriveOriginal(db, { productId: product, file: { id: file.id, name, size: 10 }, userId, asIs: true, shot: { shootStepId, variantKey: null, variantLabel: null } })).id;
    };
    const box = { combo: await shot(productId, 'caja-combo.jpg', steps.combo), arriba: await shot(productId, 'caja-arriba.jpg', steps.arriba), cajas: await shot(productId, 'caja-cajas.jpg', steps.cajas), aros: await shot(productId, 'caja-aros.jpg', steps.aros), suelta: await shot(productId, 'caja-suelta.jpg', null) };
    const mislaid = { combo: await shot(oldId, 'combo-completo.jpg', steps.combo), cajas: await shot(oldId, 'combo-cajas.jpg', steps.cajas) };

    // Las del combo que quedaron en otro producto: pasan con su paso.
    const moved = await movePhotosToProduct(db, { accountId, fromPublicationId: oldPub, toPublicationId: comboPub, editIds: [mislaid.combo, mislaid.cajas], userId });
    expect(moved.moved.map((m) => m.step)).toEqual(['Combo completo', 'Cajas del lado de la etiqueta']);
    expect(await db.photoEdit.count({ where: { productId: oldId } })).toBe(0);
    expect((await db.photoEdit.findMany({ where: { productId: comboId }, orderBy: { position: 'asc' }, select: { id: true, shootStepId: true } }))).toEqual([
      { id: mislaid.combo, shootStepId: steps.combo },
      { id: mislaid.cajas, shootStepId: steps.cajas },
    ]);
    await expect(movePhotosToProduct(db, { accountId, fromPublicationId: oldPub, toPublicationId: comboPub, editIds: [box.aros], userId })).rejects.toThrow('No están entre las fotos');

    // Las de detalle de la caja: todas menos las que dicen cuánto trae.
    const r = await copyPhotosToProduct(db, { accountId, fromPublicationId: boxPub, toPublicationId: comboPub, steps: ['todos', 'sin paso'], userId });
    expect(r.copied.map((c) => c.step)).toEqual(['Pistón desde arriba', 'Aros', null]);
    expect(r.own.sort()).toEqual(['Cajas del lado de la etiqueta', 'Combo completo']);
    const copies = await db.photoEdit.findMany({ where: { productId: comboId, copiedFromId: { not: null } }, orderBy: { position: 'asc' } });
    expect(copies.map((c) => [c.copiedFromId, c.shootStepId, c.asIs])).toEqual([
      [box.arriba, steps.arriba, true],
      [box.aros, steps.aros, true],
      [box.suelta, null, true],
    ]);
    // Cada copia es un archivo propio, en la carpeta del combo.
    const owner = await photoOwner(db, comboId);
    const comboFolder = await withDriveToken(db, (token, email) => ensureFolder(db, token, email, photoFolder(owner.account, owner.product, 'originales')));
    expect(namesIn(comboFolder)).toEqual(['caja-aros · de Kit de pistones.jpg', 'caja-arriba · de Kit de pistones.jpg', 'caja-suelta · de Kit de pistones.jpg']);
    expect(new Set([...copies.map((c) => c.originalUrl), ...Object.values(box).map((id) => id)]).size).toBe(8);
    // La caja conserva todas las suyas.
    expect(await db.photoEdit.count({ where: { productId } })).toBe(5);
    // Quedan elegidas en el combo, en el lugar de su paso, con la suya de portada: ninguna de la caja va primera.
    const media = (await db.publication.findUniqueOrThrow({ where: { id: comboPub } })).media as { editId: string }[];
    expect(media.map((m) => m.editId)).toEqual([mislaid.combo, copies[0].id, mislaid.cajas, copies[1].id, copies[2].id]);
    // En el registro de la de destino, con el producto del que salieron.
    const log = await db.channelSyncChange.findMany({ where: { publicationId: comboPub }, orderBy: { id: 'asc' } });
    expect(log.map((l) => [l.kind, l.message])).toEqual([
      ['MOVED_FROM_PRODUCT', '2 fotos pasadas desde Individual viejo: Combo completo, Cajas del lado de la etiqueta.'],
      ['COPIED_FROM_PRODUCT', '3 fotos copiadas de Kit de pistones: Pistón desde arriba, Aros, sin paso.'],
    ]);

    // Otra vez: no se repiten. Y pedir solo un paso propio no copia nada.
    const again = await copyPhotosToProduct(db, { accountId, fromPublicationId: boxPub, toPublicationId: comboPub, steps: ['todos', 'sin paso'], userId });
    expect([again.copied.length, again.already]).toEqual([0, 3]);
    expect(await db.photoEdit.count({ where: { productId: comboId } })).toBe(5);
    await expect(copyPhotosToProduct(db, { accountId, fromPublicationId: boxPub, toPublicationId: comboPub, steps: ['Combo completo'], userId })).rejects.toThrow('no tiene fotos listas');
  });

  it('de una foto corregida se copia la corregida, no su original, y en el otro producto se llama corregida', async () => {
    const channel = await db.channel.upsert({ where: { kind: 'MERCADOLIBRE' }, update: {}, create: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    const store = await db.store.create({ data: { accountId, channelId: channel.id, name: 'Tienda' } });
    const protocol = await db.shootProtocol.create({ data: { accountId, name: 'Subconjuntos' } });
    const stepId = (await db.shootStep.create({ data: { protocolId: protocol.id, title: 'Aros', position: 0, mediaPosition: 0 } })).id;
    const comboId = (await db.product.create({ data: { accountId, name: 'Combo de 4', productType: 'Pistón' } })).id;
    const pub = async (id: string) => (await db.publication.create({ data: { productId: id, storeId: store.id, title: 'Publicación', channelStatus: 'UNPUBLISHED' } })).id;
    const [boxPub, comboPub] = [await pub(productId), await pub(comboId)];
    // Una foto corregida: su original sin editar y su JPG final aprobado.
    const original = google.addFile({ name: 'aros.heic', mimeType: 'image/heic', parents: [await folder('originales')], data: Buffer.from('ORIGINAL SIN EDITAR') });
    const final = google.addFile({ name: 'aros.jpg', mimeType: 'image/jpeg', parents: [await folder('corregidas')], data: Buffer.from('CORREGIDA') });
    const edit = await db.photoEdit.create({ data: { productId, source: 'UPLOAD', originalUrl: `drive:${original.id}`, originalName: 'aros.heic', originalType: 'image/heic', originalSize: 19, shot: true, shootStepId: stepId, placedAt: new Date() } });
    await db.photoStepRun.create({ data: { editId: edit.id, step: LAST_PHOTO_STEP, status: 'APPROVED', settings: {}, jpgUrl: `drive:${final.id}` } });
    // Y una que el producto usa tal cual.
    const plain = google.addFile({ name: 'caja.jpg', mimeType: 'image/jpeg', parents: [await folder('originales')], data: Buffer.from('TAL CUAL') });
    const asIs = await addDriveOriginal(db, { productId, file: { id: plain.id, name: 'caja.jpg', size: 8 }, userId, asIs: true, shot: { shootStepId: null, variantKey: null, variantLabel: null } });

    await copyPhotosToProduct(db, { accountId, fromPublicationId: boxPub, toPublicationId: comboPub, steps: ['todos', 'sin paso'], userId });
    const copies = await db.photoEdit.findMany({ where: { productId: comboId }, orderBy: { position: 'asc' } });
    const dataOf = (ref: string) => google.files.get(ref.replace('drive:', ''))!.data.toString();
    expect(copies.map((c) => [c.copiedFromId, dataOf(c.originalUrl)])).toEqual([[edit.id, 'CORREGIDA'], [asIs.id, 'TAL CUAL']]);
    // En el combo se llaman como lo que son, con el producto del que salieron.
    const labels = (await loadMediaSources(db, accountId, comboPub)).available.corrected.map((m) => m.label);
    expect(labels).toEqual(['Corregida 1, de Kit de pistones', 'Original 2, sin editar, de Kit de pistones']);
    // Una copia de antes de guardar de qué archivo salió se nombra igual, por cómo es la foto de origen.
    await db.photoEdit.updateMany({ where: { productId: comboId }, data: { copiedFromFile: null } });
    expect((await loadMediaSources(db, accountId, comboPub)).available.corrected.map((m) => m.label)).toEqual(labels);
  });

  it('las fotos de producto de un combo se llenan solas según su protocolo, siguen al producto y esperan a las que faltan', async () => {
    const channel = await db.channel.upsert({ where: { kind: 'MERCADOLIBRE' }, update: {}, create: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    const store = await db.store.create({ data: { accountId, channelId: channel.id, name: 'Tienda' } });
    const protocol = async (name: string, productType: string, position: number) => (await db.shootProtocol.create({ data: { accountId, name, productType, position } })).id;
    const [rods, bearings, kit] = [await protocol('Bielas', 'Biela', 0), await protocol('Cojinetes', 'Cojinete', 1), await protocol('Biela con cojinetes', 'Combo de biela', 2)];
    const rodFront = await addStep(db, { accountId, protocolId: rods, input: { title: 'Frente', kind: 'PHOTO' } });
    await addStep(db, { accountId, protocolId: rods, input: { title: 'Lateral', kind: 'PHOTO' } });
    const bearingFront = await addStep(db, { accountId, protocolId: bearings, input: { title: 'Frente', kind: 'PHOTO' } });
    const spin = await addStep(db, { accountId, protocolId: bearings, input: { title: 'Giro', kind: 'VIDEO' } });
    const whole = await addStep(db, { accountId, protocolId: kit, input: { title: 'Conjunto', kind: 'PHOTO' } });
    // Un paso Foto de producto trae la foto de un paso de foto de otro protocolo.
    await expect(addStep(db, { accountId, protocolId: kit, input: { title: 'Biela', kind: 'PRODUCT' } })).rejects.toThrow('Elegí de qué protocolo');
    await expect(addStep(db, { accountId, protocolId: kit, input: { title: 'Biela', kind: 'PRODUCT', sourceStepId: whole } })).rejects.toThrow('de otro protocolo');
    await expect(addStep(db, { accountId, protocolId: kit, input: { title: 'Biela', kind: 'PRODUCT', sourceStepId: spin } })).rejects.toThrow('de un paso de foto');
    const fromRod = await addStep(db, { accountId, protocolId: kit, input: { title: 'Biela, de frente', kind: 'PRODUCT', sourceStepId: rodFront } });
    const fromBearing = await addStep(db, { accountId, protocolId: kit, input: { title: 'Cojinete, de frente', kind: 'PRODUCT', sourceStepId: bearingFront } });
    const view = (await listProtocols(db, accountId)).find((p) => p.id === kit)!;
    expect(view.steps.map((st) => [st.kind, st.source?.protocolName ?? null, st.source?.title ?? null])).toEqual([['PHOTO', null, null], ['PRODUCT', 'Bielas', 'Frente'], ['PRODUCT', 'Cojinetes', 'Frente']]);
    expect(view.mediaOrder).toEqual([whole, fromRod, fromBearing]);

    const product = async (name: string, productType: string) => (await db.product.create({ data: { accountId, name, productType } })).id;
    const [rod, bearing, combo] = [await product('Biela B1', 'Biela'), await product('Cojinete C1', 'Cojinete'), await product('Biela con cojinetes', 'Combo de biela')];
    await db.comboItem.createMany({ data: [{ comboId: combo, productId: rod, position: 0 }, { comboId: combo, productId: bearing, position: 1 }] });
    const pubId = (await db.publication.create({ data: { productId: combo, storeId: store.id, title: 'Combo', channelStatus: 'UNPUBLISHED' } })).id;
    // El operario no ve los pasos que se llenan solos.
    expect((await shootPlan(db, accountId, combo))!.protocols.find((p) => p.id === kit)!.steps.map((st) => st.title)).toEqual(['Conjunto']);
    const shot = async (productId: string, name: string, shootStepId: string) => {
      const owner = await photoOwner(db, productId);
      const parent = await withDriveToken(db, (token, email) => ensureFolder(db, token, email, photoFolder(owner.account, owner.product, 'originales')));
      const file = google.addFile({ name, mimeType: 'image/jpeg', parents: [parent], data: Buffer.from(name) });
      return (await addDriveOriginal(db, { productId, file: { id: file.id, name, size: 10 }, userId, asIs: true, shot: { shootStepId, variantKey: null, variantLabel: null } })).id;
    };
    const media = async () => ((await db.publication.findUniqueOrThrow({ where: { id: pubId } })).media as { editId: string }[] | null)?.map((m) => m.editId) ?? null;
    const copyOf = async (from: string) => (await db.photoEdit.findFirstOrThrow({ where: { productId: combo, copiedFromId: from, archivedAt: null } })).id;

    // La biela ya tiene su foto; el cojinete todavía no.
    const rodPhoto = await shot(rod, 'biela-frente.jpg', rodFront);
    // Se saca la foto del combo: queda lista y se llena la de la biela, en el lugar de su paso.
    const wholePhoto = await shot(combo, 'conjunto.jpg', whole);
    await placeShotPhotosQuietly(db, combo);
    const rodCopy = await copyOf(rodPhoto);
    expect(await media()).toEqual([wholePhoto, rodCopy]);
    const waiting = (await comboPhotoPlan(db, combo))!;
    expect([waiting.kept, waiting.add.length, waiting.remove.length]).toEqual([1, 0, 0]);
    expect(waiting.missing).toEqual([{ stepTitle: 'Cojinete, de frente', sourceTitle: 'Frente', productName: 'Cojinete C1' }]);

    // Cuando el cojinete tiene su foto, entra sola al combo.
    const bearingPhoto = await shot(bearing, 'cojinete-frente.jpg', bearingFront);
    await placeShotPhotosQuietly(db, bearing);
    const bearingCopy = await copyOf(bearingPhoto);
    expect(await media()).toEqual([wholePhoto, rodCopy, bearingCopy]);
    expect((await comboPhotoPlan(db, combo))!.missing).toEqual([]);
    // Otra vuelta no repite nada.
    await placeShotPhotosQuietly(db, rod);
    expect(await db.photoEdit.count({ where: { productId: combo, archivedAt: null } })).toBe(3);

    // La foto de la biela se rehace: el combo queda con la nueva, en el mismo lugar.
    const owner = await photoOwner(db, rod);
    const rodFolder = await withDriveToken(db, (token, email) => ensureFolder(db, token, email, photoFolder(owner.account, owner.product, 'originales')));
    const redone = google.addFile({ name: 'biela-frente-nueva.jpg', mimeType: 'image/jpeg', parents: [rodFolder], data: Buffer.from('nueva') });
    await db.photoEdit.update({ where: { id: rodPhoto }, data: { originalUrl: `drive:${redone.id}`, originalName: 'biela-frente-nueva.jpg' } });
    // Con el orden cambiado a mano: la nueva va donde estaba la vieja.
    await db.publication.update({ where: { id: pubId }, data: { media: [{ kind: 'edit', editId: rodCopy }, { kind: 'edit', editId: wholePhoto }, { kind: 'edit', editId: bearingCopy }] } });
    const [changed] = await refreshComboPhotos(db, rod);
    expect([changed.added, changed.replaced, changed.removed]).toEqual([0, 1, 0]);
    const newRodCopy = await copyOf(rodPhoto);
    expect(newRodCopy).not.toBe(rodCopy);
    expect(await media()).toEqual([newRodCopy, wholePhoto, bearingCopy]);
    expect((await db.photoEdit.findUniqueOrThrow({ where: { id: rodCopy } })).archivedAt).not.toBeNull();

    // El cojinete sale del combo: su foto ya no va.
    await db.comboItem.deleteMany({ where: { comboId: combo, productId: bearing } });
    const [gone] = await refreshComboPhotos(db, combo);
    expect([gone.added, gone.replaced, gone.removed]).toEqual([0, 0, 1]);
    expect(await media()).toEqual([newRodCopy, wholePhoto]);
    // Queda en el registro de la publicación del combo.
    const log = await db.channelSyncChange.findMany({ where: { publicationId: pubId }, orderBy: { id: 'asc' } });
    expect(log.map((l) => l.message)).toEqual([
      'Fotos de producto del combo: 1 de producto sumadas. De Biela B1.',
      'Fotos de producto del combo: 1 de producto sumadas. De Cojinete C1.',
      'Fotos de producto del combo: 1 cambiadas por la que se rehízo. De Biela B1.',
      'Fotos de producto del combo: 1 sacadas porque ya no van.',
    ]);
    // Un producto que no es combo, o un combo sin esos pasos: nada.
    expect(await comboPhotoPlan(db, rod)).toBeNull();
  });

  it('lee y manda a la papelera lo que está en el Drive', async () => {
    const f = google.addFile({ name: 'x.jpg', mimeType: 'image/jpeg', parents: ['root'], data: Buffer.from('hola') });
    expect(await (await readStored(db, `drive:${f.id}`))!.text()).toBe('hola');
    await removeStored(db, `drive:${f.id}`);
    expect(f.trashed).toBe(true);
    expect(await readStored(db, 'drive:no-esta')).toBeNull();
  });

  it('los archivos del fabricante se anotan solo si están en su carpeta', async () => {
    const elsewhere = google.addFile({ name: 'catalogo.pdf', mimeType: 'application/pdf', parents: ['root'], data: Buffer.alloc(10) });
    await expect(addUploadedProductFile(db, { productId, fileId: elsewhere.id, userId })).rejects.toThrow('carpeta del producto');
    const fabricante = [...google.files.values()].find((x) => x.name === 'Fabricante')!;
    const ok = google.addFile({ name: 'catalogo.pdf', mimeType: 'application/pdf', parents: [fabricante.id], data: Buffer.alloc(10) });
    expect(await addUploadedProductFile(db, { productId, fileId: ok.id, userId })).toMatchObject({ kind: 'PDF', url: `drive:${ok.id}`, size: 10 });
  });

  it('pasa al Drive lo que quedó en Vercel, sin borrar nada, y después se borra de Vercel', async () => {
    const blob = (name: string, content = 'contenido') => {
      const u = `${vercelBase}/files/viejo/${name}`;
      blobs.set(u, Buffer.from(content));
      return u;
    };
    const edit = await db.photoEdit.create({
      data: { productId, source: 'UPLOAD', originalUrl: blob('original.heic'), originalName: 'IMG_9.HEIC', originalType: 'image/heic', originalSize: 9, previewUrl: blob('antes.jpg') },
    });
    const run = await db.photoStepRun.create({
      data: { editId: edit.id, step: 0, status: 'APPROVED', settings: {}, previewUrl: blob('vista.jpg'), jpgUrl: blob('final.jpg', 'final'), pngUrl: blob('final.png') },
    });
    await db.productFile.create({ data: { productId, kind: 'PDF', name: 'catalogo.pdf', contentType: 'application/pdf', size: 3, url: blob('catalogo.pdf') } });
    blob('huerfano.jpg');
    expect(await vercelLeft(db)).toBe(6);
    await expect(deleteVercelBatch(db, { budgetMs: 10_000 })).rejects.toThrow('primero pasalos');

    // Una tanda que se queda sin tiempo después del primero.
    let t = 0;
    const r1 = await moveBatch(db, { budgetMs: 5, now: () => (t += 4) });
    expect(r1).toMatchObject({ moved: 1, left: 5, problems: [] });
    const r2 = await moveBatch(db, { budgetMs: 60_000 });
    expect(r2).toMatchObject({ moved: 5, left: 0, problems: [] });
    expect(blobs.size).toBe(7);

    const e = await db.photoEdit.findUniqueOrThrow({ where: { id: edit.id } });
    const r = await db.photoStepRun.findUniqueOrThrow({ where: { id: run.id } });
    const file = (ref: string | null) => google.files.get(ref!.replace('drive:', ''))!;
    expect(file(e.originalUrl)).toMatchObject({ name: 'IMG_9.HEIC', parents: [await folder('originales')] });
    expect(file(e.previewUrl).parents).toEqual([await folder('trabajo')]);
    expect(file(r.jpgUrl).data.toString()).toBe('final');
    // La final aprobada quedó en Corregidas.
    expect(namesIn(await folder('corregidas'))).toEqual(['IMG_9.jpg', 'IMG_9.png']);
    expect(file((await db.productFile.findFirstOrThrow()).url).parents[0]).toBe([...google.files.values()].find((x) => x.name === 'Fabricante')!.id);

    // Con todo en el Drive, se borra de Vercel, también lo que no estaba anotado.
    expect(await deleteVercelBatch(db, { budgetMs: 10_000 })).toEqual({ deleted: 7, more: false });
    expect(blobs.size).toBe(0);
  });

  it('lo que ya no estaba en Vercel queda anotado y no corta la tanda', async () => {
    await db.productFile.create({ data: { productId, kind: 'PDF', name: 'perdido.pdf', contentType: 'application/pdf', size: 3, url: `${vercelBase}/files/no-esta.pdf` } });
    const u = `${vercelBase}/files/ok.pdf`;
    blobs.set(u, Buffer.from('ok'));
    await db.productFile.create({ data: { productId, kind: 'PDF', name: 'ok.pdf', contentType: 'application/pdf', size: 2, url: u } });
    const r = await moveBatch(db, { budgetMs: 60_000 });
    expect(r).toEqual({ moved: 1, left: 1, problems: ['perdido.pdf: ya no estaba en Vercel.'] });
  });
});
