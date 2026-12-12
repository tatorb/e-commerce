import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prisma, PrismaClient } from '@/generated/prisma/client';
import type { McpContext } from '@/lib/mcp/tool';

// Las fotos y los videos desde Claude. Datos inventados.

const url = process.env.TEST_DATABASE_URL;

vi.hoisted(() => {
  process.env.DATABASE_URL = process.env.TEST_DATABASE_URL ?? 'postgresql://sin-base@localhost/sin-base';
});

const { handleRpc, toolList } = await import('@/lib/mcp/server');

describe('herramientas de fotos y videos en la lista', () => {
  it('ver solo lee; elegir pisa lo elegido', () => {
    const tools = new Map(toolList().map((t) => [t.name, t.annotations]));
    expect(tools.get('get_publication_media')).toMatchObject({ readOnlyHint: true });
    expect(tools.get('set_publication_media')).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(tools.get('add_channel_photos')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
    expect(tools.get('set_photo_as_is')).toMatchObject({ readOnlyHint: false, destructiveHint: false });
  });
});

describe.skipIf(!url)('fotos y videos desde Claude', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  const ctx: McpContext = { db, userId: 'u1', access: { isAdmin: true, permissions: {}, accountIds: [] }, baseUrl: 'https://app.ejemplo.com' };
  let kitId = '';
  let otherId = '';
  let videoId = '';

  beforeEach(async () => {
    await db.$executeRawUnsafe(
      'TRUNCATE text_image_versions, text_images, publication_clips, product_videos, channel_copies, assets, photo_edits, competitor_listings, pipeline_movements, publications, products, stores, channels, accounts, users CASCADE',
    );
    await db.user.create({ data: { id: 'u1', name: 'Persona', email: 'persona@example.com' } });
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    const accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Cuenta de prueba' } })).id;
    const store = await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA' } });
    const product = await db.product.create({
      data: {
        accountId,
        name: 'Aros de prueba',
        variants: { create: [{ sku: 'AR-1-00', measure: 'STD', position: 0 }, { sku: 'AR-1-50', measure: '0.50', position: 1 }] },
        assets: { create: [{ kind: 'PHOTO', url: 'https://fotos.ejemplo.com/aro.jpg', position: 0 }] },
      },
    });
    const pub = (externalId: string, photoIds: string[]) =>
      db.publication.create({
        data: {
          productId: product.id,
          storeId: store.id,
          externalId,
          title: `Aros ${externalId}`,
          channelCopy: {
            create: {
              readAt: new Date(),
              status: 'ACTIVE',
              photos: photoIds.map((p) => `https://ml.ejemplo.com/${p}.jpg`),
              photoIds,
              variations: [
                { sku: 'AR-1-00', measure: 'STD', photoIds },
                { sku: 'AR-1-50', measure: '0.50', photoIds },
              ],
            },
          },
        },
      });
    kitId = (await pub('MLA1110001', ['F1', 'F2'])).id;
    otherId = (await pub('MLA1110002', ['G1'])).id;
    videoId = (await db.productVideo.create({ data: { productId: product.id, driveFileId: 'drive-1', name: 'clip.mp4', mimeType: 'video/mp4', origin: 'APP', durationMs: 30_000 } })).id;
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  async function call(name: string, args: Record<string, unknown> = {}) {
    const r = (await handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, ctx)) as {
      result: { content: { text: string }[]; isError?: boolean };
    };
    const text = r.result.content[0].text;
    return { text, isError: r.result.isError === true, data: r.result.isError ? null : JSON.parse(text) };
  }

  it('una familia: cada medida con sus fotos, marcadas por medida', async () => {
    const product = await db.product.findFirstOrThrow({ include: { variants: { orderBy: { position: 'asc' } } } });
    const { measuresOf } = await import('@/lib/media');
    const [std, half] = measuresOf(product.variants);
    const store = await db.store.findFirstOrThrow();
    // Cada medida es una publicación sin medidas en el canal, con sus propias fotos.
    await db.channelCopy.update({ where: { publicationId: kitId }, data: { variations: [] } });
    await db.channelCopy.update({ where: { publicationId: otherId }, data: { variations: [] } });
    await db.publication.update({ where: { id: kitId }, data: { variantKey: std.key } });
    await db.publication.update({ where: { id: otherId }, data: { variantKey: half.key } });
    const family = await db.listingFamily.create({ data: { storeId: store.id, productId: product.id, leadId: kitId } });
    await db.publication.updateMany({ where: { id: { in: [kitId, otherId] } }, data: { familyId: family.id } });

    // La vista es la de la familia: sus dos medidas y las fotos del canal de cada una, con su medida.
    const view = (await call('get_publication_media', { publicacion: 'MLA1110001' })).data;
    expect(view.medidas.map((m: { nombre: string }) => m.nombre)).toEqual(['STD', '0.50']);
    expect(view.para_elegir.en_el_canal.map((f: { foto: string; en_el_canal_en_la_medida: string[] }) => [f.foto, f.en_el_canal_en_la_medida])).toEqual([
      ['canal:F1', ['STD']],
      ['canal:F2', ['STD']],
      ['canal:G1', ['0.50']],
    ]);
    const r = await call('set_publication_media', {
      publicacion: 'MLA1110001',
      fotos: [
        { foto: 'canal:F1', medidas: ['STD'] },
        { foto: 'canal:G1', medidas: ['0.50'] },
        { foto: 'link:https://fotos.ejemplo.com/aro.jpg' },
        { foto: 'canal:F2', medidas: ['STD'] },
      ],
    });
    // Cada medida con las suyas, y la de todas en el lugar 2 de cada una, no al final.
    expect(r.data.por_medida.map((m: { medida: string; publicacion: string; fotos: { foto: string }[] }) => [m.medida, m.publicacion, m.fotos.map((f) => f.foto)])).toEqual([
      ['STD', 'MLA1110001', ['canal:F1', 'link:https://fotos.ejemplo.com/aro.jpg', 'canal:F2']],
      ['0.50', 'MLA1110002', ['canal:G1', 'link:https://fotos.ejemplo.com/aro.jpg']],
    ]);
    expect(r.data.elegidas.map((e: { foto: string; medidas: string[] | string }) => [e.foto, e.medidas])).toEqual([
      ['canal:F1', ['STD']],
      ['link:https://fotos.ejemplo.com/aro.jpg', 'todas'],
      ['canal:F2', ['STD']],
      ['canal:G1', ['0.50']],
    ]);
    // La revisión en tanda: una fila por medida publicada, con sus publicaciones.
    const audit = (await call('media_audit', { publicaciones: ['MLA1110001'] })).data;
    expect(audit.medidas.map((m: { medida: string; publicaciones: string[]; fotos_del_protocolo: number; clip: string; accion: string }) => [m.medida, m.publicaciones, m.fotos_del_protocolo, m.clip, m.accion])).toEqual([
      ['0.50', ['MLA1110002 (principal): Activa'], 0, 'sin video', 'nada'],
      ['STD', ['MLA1110001 (principal): Activa'], 0, 'sin video', 'nada'],
    ]);
    expect((await call('media_audit', {})).text).toContain('Decí qué revisar');

    // Armar como el protocolo: la 0.50 tiene fotos nuevas y la STD no.
    const account = await db.account.findFirstOrThrow();
    const protocol = await db.shootProtocol.create({ data: { accountId: account.id, name: 'Aros' } });
    const step = (title: string, at: number) => db.shootStep.create({ data: { protocolId: protocol.id, title, position: at, mediaPosition: at } });
    const [combo, aros] = [await step('Combo completo', 1), await step('Aros', 2)];
    let n = 0;
    const photo = async (name: string, shootStepId: string | null, variantKey: string | null) => {
      const e = await db.photoEdit.create({
        data: { productId: product.id, source: 'UPLOAD', originalUrl: `drive:${name}`, originalName: `${name}.jpg`, originalType: 'image/jpeg', originalSize: 10, width: 2000, height: 2000, position: n++, shootStepId, variantKey, variantLabel: variantKey ? '0.50' : null },
      });
      await db.photoStepRun.create({ data: { editId: e.id, step: 0, status: 'APPROVED', settings: {}, jpgUrl: `drive:${name}-final` } });
      return e.id;
    };
    const arosId = await photo('aros', aros.id, half.key);
    const comboId = await photo('combo', combo.id, half.key);
    await photo('aros-otra', aros.id, half.key);
    await photo('suelta', null, null);
    const text = await db.textImage.create({ data: { accountId: account.id, content: {}, slot: 1, pngRef: 'drive:texto', pngAt: new Date(), publications: { create: [{ publicationId: kitId }, { publicationId: otherId }] } } });
    const table = await db.textImage.create({ data: { accountId: account.id, content: {}, slot: 9, fromDrive: true, fileName: 'Tabla técnica.jpg', pngRef: 'drive:tabla', pngAt: new Date(), publications: { create: [{ publicationId: kitId }, { publicationId: otherId }] } } });
    await db.publication.updateMany({ where: { id: { in: [kitId, otherId] } }, data: { media: Prisma.DbNull } });
    const arranged = (await call('set_publication_media', { publicaciones: ['MLA1110001', 'MLA1110002'], ordenar_como_el_protocolo: true })).data;
    // Las dos son de la misma familia: se arma una vez.
    expect(arranged.publicaciones).toHaveLength(1);
    // La STD no tiene fotos del protocolo: conserva las suyas, con la imagen con texto 1 segunda, detrás de su portada, y la tabla tercera.
    expect(arranged.publicaciones[0].galerias).toEqual([
      { publicacion: 'MLA1110001', medida: 'STD', fotos: 4, conserva_las_del_canal: true, orden: 'foto del canal, imagen con texto 1, tabla técnica, foto del canal' },
      { publicacion: 'MLA1110002', medida: '0.50', fotos: 4, orden: 'combo completo, imagen con texto 1, tabla técnica, aros' },
    ]);
    expect(arranged.publicaciones[0].medidas_que_conservan_las_del_canal).toEqual(['STD']);
    expect(arranged.publicaciones[0].avisos.join(' ')).toMatch(/no ser de un paso del protocolo.*segunda foto de un mismo paso/);
    // La STD sigue con las suyas del canal, su portada primera; la 0.50, con las nuevas.
    const ids = async (id: string) => ((await db.publication.findUniqueOrThrow({ where: { id } })).media as { editId?: string; id?: string }[]).map((m) => m.editId ?? m.id);
    expect(await ids(kitId)).toEqual(['F1', text.id, table.id, 'F2']);
    expect(await ids(otherId)).toEqual([comboId, text.id, table.id, arosId]);

    // El control cuenta un paso por medida, no fotos: Aros tiene dos fotos de 0.50 y cuenta una vez.
    const row = async (measure: string) => (await call('media_audit', { publicaciones: ['MLA1110001'] })).data.medidas.find((m: { medida: string }) => m.medida === measure);
    expect(await row('0.50')).toMatchObject({ fotos_del_protocolo: 2, en_el_canal: 0, fotos_viejas_que_quedarian: ['G1'] });
    // Una corregida suelta que está en la galería del canal no es una foto vieja.
    const loose = await db.photoEdit.findFirstOrThrow({ where: { originalName: 'suelta.jpg' } });
    await db.channelCopy.update({ where: { publicationId: otherId }, data: { photoOrigins: { G1: loose.id } } });
    expect((await row('0.50')).fotos_viejas_que_quedarian).toEqual([]);

    // A la suelta se le marca el paso: entra al ordenar, en todas las medidas, y ya no queda afuera.
    const steps = (await call('set_photo_step', { publicacion: 'MLA1110001' })).data;
    expect(steps.pasos.map((x: { paso: string }) => x.paso)).toEqual(['Combo completo', 'Aros']);
    expect(steps.fotos.find((f: { foto: string }) => f.foto === `corregida:${loose.id}`).paso).toBeNull();
    expect((await call('set_photo_step', { publicacion: 'MLA1110001', fotos: [{ foto: `corregida:${loose.id}`, paso: 'no existe' }] })).text).toContain('No hay un paso');
    const marked = (await call('set_photo_step', { publicacion: 'MLA1110001', fotos: [{ foto: `corregida:${loose.id}`, paso: 'aros' }] })).data;
    expect(marked).toMatchObject({ listo: true, fotos_cambiadas: 1 });
    expect(marked.fotos.find((f: { foto: string }) => f.foto === `corregida:${loose.id}`).paso).toBe('Aros');
    const again = (await call('set_publication_media', { publicacion: 'MLA1110001', ordenar_como_el_protocolo: true })).data;
    expect((again.avisos ?? []).join(' ')).not.toContain('no ser de un paso del protocolo');
    expect(await ids(kitId)).toEqual([loose.id, text.id, table.id]);
    expect(await ids(otherId)).toEqual([comboId, text.id, table.id, arosId, loose.id]);
  });

  it('las imágenes con texto y tablas viejas del canal se reconocen comparando con las versiones anteriores del Drive, y se sacan al ordenar', async () => {
    const sharp = (await import('sharp')).default;
    const { findOldTextsInChannel } = await import('@/lib/text-images/old-versions');
    const { keptGallery } = await import('@/lib/family-media');
    const { loadMediaSources } = await import('@/lib/media');
    // Tres imágenes bien distintas: una imagen con texto vieja, una tabla vieja y una foto común.
    const image = async (draw: (x: number, y: number) => number) => {
      const raw = Buffer.alloc(64 * 64 * 3);
      for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) raw.fill(draw(x, y), (y * 64 + x) * 3, (y * 64 + x) * 3 + 3);
      return new Uint8Array(await sharp(raw, { raw: { width: 64, height: 64, channels: 3 } }).png().toBuffer());
    };
    const oldText = await image((x, y) => ((x >> 3) + (y >> 4)) % 2 === 0 ? 240 : 20);
    const oldTable = await image((x, y) => (y % 12 < 2 || x % 20 < 2 ? 0 : 255));
    const common = await image((x, y) => Math.min(255, Math.round(Math.hypot(x - 20, y - 40) * 5)));
    const account = await db.account.findFirstOrThrow();
    const product = await db.product.findFirstOrThrow();
    // La imagen con texto de ahora, que no está en el canal.
    await db.textImage.create({ data: { accountId: account.id, content: {}, slot: 1, pngRef: 'drive:texto-nuevo', pngAt: new Date(), publications: { create: [{ publicationId: kitId }] } } });
    const loaders = {
      // La carpeta del Drive, con la papelera: la de ahora y dos versiones anteriores.
      folder: async () => [
        { id: 'texto-nuevo', name: 'imagen con texto 1.png', app: true },
        { id: 'texto-viejo', name: 'imagen con texto 1 vieja.png', app: true },
        { id: 'tabla-vieja', name: 'Tabla técnica vieja.jpg', app: false },
      ],
      file: async (id: string) => (id === 'texto-viejo' ? oldText : id === 'tabla-vieja' ? oldTable : common),
      photo: async (url: string) => (url.includes('F1') ? common : url.includes('F2') ? oldText : oldTable),
    };
    await db.channelCopy.update({ where: { publicationId: kitId }, data: { photos: ['F1', 'F2', 'F3'].map((p) => `https://ml.ejemplo.com/${p}.jpg`), photoIds: ['F1', 'F2', 'F3'], variations: [] } });
    const r = await findOldTextsInChannel(db, { productIds: [product.id], budgetMs: 60_000, loaders });
    expect(r.pending).toBe(false);
    expect(r.found.filter((f) => f.externalId === 'MLA1110001').map((f) => [f.photoId, f.kind])).toEqual([
      ['F2', 'TEXT'],
      ['F3', 'TABLE'],
    ]);
    // La de ahora no se guarda como versión vieja.
    expect((await db.textImageVersion.findMany({ orderBy: { fileId: 'asc' } })).map((v) => [v.fileId, v.kind])).toEqual([
      ['tabla-vieja', 'TABLE'],
      ['texto-viejo', 'TEXT'],
    ]);
    // get_publication_media las marca.
    const view = (await call('get_publication_media', { publicacion: 'MLA1110001' })).data;
    expect(view.para_elegir.en_el_canal.map((f: { foto: string; es?: string }) => [f.foto, f.es ?? null])).toEqual([
      ['canal:F1', null],
      ['canal:F2', 'imagen con texto vieja'],
      ['canal:F3', 'tabla vieja'],
    ]);
    // Al armar la galería de una medida sin fotos del protocolo, las viejas salen y la de ahora va segunda.
    const s = await loadMediaSources(db, account.id, kitId);
    expect(keptGallery(s.current, s.protocolTexts, s.textInChannel).map((x) => (x.kind === 'channel' ? x.id : x.kind))).toEqual(['F1', 'text']);
    // Ya comparado: no se vuelve a bajar nada hasta que cambien las fotos del canal.
    const none = { ...loaders, photo: async () => { throw new Error('no hacía falta'); } };
    expect((await findOldTextsInChannel(db, { productIds: [product.id], budgetMs: 60_000, loaders: none })).found).toEqual([]);
  });

  it('muestra lo que hay para elegir, con claves que sirven para elegir', async () => {
    const r = await call('get_publication_media', { publicacion: 'MLA1110001' });
    expect(r.data.sigue_a_las_del_canal).toBe(true);
    expect(r.data.medidas.map((m: { nombre: string }) => m.nombre)).toEqual(['STD', '0.50']);
    expect(r.data.elegidas.map((f: { foto: string }) => f.foto)).toEqual(['canal:F1', 'canal:F2']);
    expect(r.data.para_elegir.del_producto).toEqual([expect.objectContaining({ foto: 'link:https://fotos.ejemplo.com/aro.jpg', elegida: false })]);
    expect(r.data.videos).toEqual([expect.objectContaining({ video: videoId, nombre: 'clip.mp4', duracion_seg: 30, es_clip: false })]);
  });

  it('elige, ordena y marca medidas; los clips y las medidas de los videos; y vuelve a las del canal', async () => {
    const r = await call('set_publication_media', {
      publicacion: 'MLA1110001',
      fotos: [{ foto: 'link:https://fotos.ejemplo.com/aro.jpg' }, { foto: 'canal:F2', medidas: ['0.50'] }],
      clips: [videoId],
      medidas_de_los_videos: [{ video: videoId, medidas: ['STD'] }],
    });
    expect(r.data.listo).toBe(true);
    expect(r.data.elegidas).toEqual([
      expect.objectContaining({ orden: 1, foto: 'link:https://fotos.ejemplo.com/aro.jpg', medidas: 'todas' }),
      expect.objectContaining({ orden: 2, foto: 'canal:F2', medidas: ['0.50'] }),
    ]);
    expect(r.data.clips).toEqual(['clip.mp4']);
    const after = await call('get_publication_media', { publicacion: 'MLA1110001' });
    expect(after.data.videos[0]).toMatchObject({ es_clip: true, orden_como_clip: 1, medidas: ['STD'] });

    // Lo que no se puede: una foto que no es de esta publicación, una medida que no existe, un video ajeno.
    expect((await call('set_publication_media', { publicacion: 'MLA1110001', fotos: [{ foto: 'canal:G1' }] })).text).toContain('No hay una foto');
    expect((await call('set_publication_media', { publicacion: 'MLA1110001', fotos: [{ foto: 'canal:F1', medidas: ['1.00'] }] })).text).toContain('STD, 0.50');
    expect((await call('set_publication_media', { publicacion: 'MLA1110001', clips: ['otro'] })).text).toContain('No hay un video');
    expect((await call('set_publication_media', { publicacion: 'MLA1110001' })).text).toContain('No mandaste nada');

    await call('set_publication_media', { publicacion: 'MLA1110001', usar_las_del_canal: true });
    expect((await db.publication.findUniqueOrThrow({ where: { id: kitId } })).media).toBeNull();
  });

  it('copia las fotos y los clips de otra publicación del mismo producto, salvo las del canal que esta no tiene', async () => {
    await call('set_publication_media', {
      publicacion: 'MLA1110001',
      fotos: [{ foto: 'canal:F1', medidas: ['STD'] }, { foto: 'link:https://fotos.ejemplo.com/aro.jpg' }],
      clips: [videoId],
    });
    const r = await call('copy_publication_data', { publicacion: 'MLA1110002', desde: 'MLA1110001', copiar: ['fotos', 'clips'] });
    expect(r.data.copiado).toEqual({ fotos: 1, fotos_del_canal_de_la_otra_que_esta_no_tiene: 1, clips: 1 });
    const copied = await call('get_publication_media', { publicacion: 'MLA1110002' });
    expect(copied.data.elegidas.map((f: { foto: string }) => f.foto)).toEqual(['link:https://fotos.ejemplo.com/aro.jpg']);
    expect(await db.publicationClip.count({ where: { publicationId: otherId } })).toBe(1);
  });

  it('a una publicación sin publicar le copia también las fotos del canal de la otra: quedan como fotos del producto, en el mismo orden, y van al crear', async () => {
    const product = await db.product.findFirstOrThrow();
    const fresh = await db.publication.create({ data: { productId: product.id, storeId: (await db.store.findFirstOrThrow()).id, title: 'Aros nuevos', channelStatus: 'UNPUBLISHED' } });
    // Sin nada para elegir de la otra, no se puede usar su foto del canal.
    expect((await call('set_publication_media', { publicacion: fresh.id, fotos: [{ foto: 'canal:F1' }] })).text).toContain('No hay una foto');
    // La de origen sigue a las del canal: F1 y F2, cada una con su lugar.
    await call('set_publication_media', { publicacion: 'MLA1110001', fotos: [{ foto: 'canal:F2' }, { foto: 'link:https://fotos.ejemplo.com/aro.jpg' }, { foto: 'canal:F1', medidas: ['STD'] }] });

    const r = await call('copy_publication_data', { publicacion: fresh.id, desde: 'MLA1110001', copiar: ['fotos'] });
    expect(r.data.copiado).toMatchObject({ fotos: 3, fotos_del_canal_que_pasaron_a_fotos_del_producto: 2 });
    expect(r.data.copiado).not.toHaveProperty('fotos_del_canal_de_la_otra_que_esta_no_tiene');
    // Quedaron como fotos del producto, sin repetir la que ya estaba.
    expect((await db.asset.findMany({ where: { productId: product.id }, orderBy: { position: 'asc' }, select: { url: true } })).map((a) => a.url)).toEqual([
      'https://fotos.ejemplo.com/aro.jpg',
      'https://ml.ejemplo.com/F2.jpg',
      'https://ml.ejemplo.com/F1.jpg',
    ]);
    // Elegidas en el mismo orden y con sus medidas, y a la vista para reordenar.
    const media = await call('get_publication_media', { publicacion: fresh.id });
    expect(media.data.elegidas.map((f: { foto: string; medidas: unknown }) => [f.foto, f.medidas])).toEqual([
      ['link:https://ml.ejemplo.com/F2.jpg', 'todas'],
      ['link:https://fotos.ejemplo.com/aro.jpg', 'todas'],
      ['link:https://ml.ejemplo.com/F1.jpg', ['STD']],
    ]);
    expect(media.data.para_elegir.del_producto.map((f: { foto: string }) => f.foto)).toEqual(['link:https://fotos.ejemplo.com/aro.jpg', 'link:https://ml.ejemplo.com/F2.jpg', 'link:https://ml.ejemplo.com/F1.jpg']);
    // Se pueden reordenar.
    expect((await call('set_publication_media', { publicacion: fresh.id, fotos: [{ foto: 'link:https://ml.ejemplo.com/F1.jpg' }, { foto: 'link:https://ml.ejemplo.com/F2.jpg' }] })).data.listo).toBe(true);
    // Al crear, van al canal por su link: no se bajan ni se vuelven a subir.
    const { picturesFor } = await import('@/lib/media');
    const saved = (await db.publication.findUniqueOrThrow({ where: { id: fresh.id } })).media as never;
    expect((await picturesFor(db, product.id, saved)).pictures).toEqual([{ kind: 'link', url: 'https://ml.ejemplo.com/F1.jpg' }, { kind: 'link', url: 'https://ml.ejemplo.com/F2.jpg' }]);
    // Ya no falta la foto para crear.
    const { createChecks } = await import('@/lib/channel-create');
    expect((await createChecks(db, { accountId: product.accountId, publicationId: fresh.id })).checks.find((c) => c.label === 'Fotos')).toMatchObject({ ok: true });
    // Copiar otra vez no duplica las fotos del producto.
    await call('copy_publication_data', { publicacion: fresh.id, desde: 'MLA1110001', copiar: ['fotos'] });
    expect(await db.asset.count({ where: { productId: product.id } })).toBe(3);
  });

  it('usar tal cual: solo fotos de la línea del producto', async () => {
    expect((await call('set_photo_as_is', { publicacion: 'MLA1110001', foto: 'no-existe', tal_cual: true })).text).toContain('No hay una foto');
  });
});
