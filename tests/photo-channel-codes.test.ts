import { PrismaPg } from '@prisma/adapter-pg';
import sharp from 'sharp';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { variantKey } from '@/domain/media';
import { LAST_PHOTO_STEP } from '@/domain/photo-steps';
import { mediaAudit } from '@/lib/media-audit';
import { findCorrectedPhotosInChannel, type PhotoLoaders } from '@/lib/photo-channel-codes';

// Reconocer entre las fotos del canal las fotos corregidas que se subieron por
// otro camino, comparando las imágenes. Datos inventados.

/** Una foto de prueba: una mancha oscura sobre blanco, en un lugar y de un tamaño. */
async function shot(at: { x: number; y: number; r: number }, side: number, format: 'jpeg' | 'webp'): Promise<Uint8Array> {
  const raw = Buffer.alloc(side * side * 3, 250);
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const dx = x / side - at.x;
      const dy = y / side - at.y;
      if (dx * dx + dy * dy < at.r * at.r) raw.fill(60 + Math.round(120 * (x / side)), (y * side + x) * 3, (y * side + x) * 3 + 3);
    }
  const img = sharp(raw, { raw: { width: side, height: side, channels: 3 } });
  return new Uint8Array(format === 'jpeg' ? await img.jpeg({ quality: 90 }).toBuffer() : await img.webp({ quality: 70 }).toBuffer());
}

const ARRIBA = { x: 0.5, y: 0.5, r: 0.3 };
const LATERAL = { x: 0.35, y: 0.6, r: 0.2 };
const CAJA = { x: 0.7, y: 0.3, r: 0.15 };

const STD = variantKey({ sku: 'SP-1 STD', measure: 'STD' })!;
const OVER = variantKey({ sku: 'SP-1 050', measure: '0,50' })!;

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('las fotos corregidas en el canal', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  let accountId = '';
  let productId = '';
  let stdId = '';
  let overId = '';
  const edits: Record<string, string> = {};
  let stored: Record<string, Uint8Array> = {};
  let channel: Record<string, Uint8Array> = {};
  let loads = 0;

  afterAll(async () => {
    await db.$disconnect();
  });

  const loaders: PhotoLoaders = {
    edit: async (ref) => stored[ref] ?? null,
    photo: async (u) => {
      loads++;
      return channel[u] ?? null;
    },
  };
  const copy = (ids: string[], sku: string) => ({
    readAt: new Date(),
    status: 'ACTIVE' as const,
    photos: ids.map((id) => `https://ml/${id}.webp`),
    photoIds: ids,
    variations: [],
    details: { sku },
  });

  async function corrected(name: string, variantKey: string | null, stepId: string, at: { x: number; y: number; r: number }) {
    const e = await db.photoEdit.create({
      data: {
        productId,
        source: 'UPLOAD',
        originalUrl: `https://deposito/${name}-original.jpg`,
        originalName: `${name}.jpg`,
        originalType: 'image/jpeg',
        originalSize: 1000,
        shootStepId: stepId,
        variantKey,
        variantLabel: variantKey,
        runs: { create: { step: LAST_PHOTO_STEP, status: 'APPROVED', settings: {}, jpgUrl: `https://deposito/${name}.jpg` } },
      },
    });
    stored[`https://deposito/${name}.jpg`] = await shot(at, 1600, 'jpeg');
    edits[name] = e.id;
  }

  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE text_images, channel_copies, publications, photo_edits, shoot_protocols, products, stores, channels, accounts CASCADE');
    stored = {};
    channel = {};
    loads = 0;
    const ch = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Prueba' } })).id;
    const storeId = (await db.store.create({ data: { accountId, channelId: ch.id, name: 'TIENDA' } })).id;
    productId = (
      await db.product.create({
        data: { accountId, name: 'Subconjunto SP-1', variants: { create: [{ sku: 'SP-1 STD', measure: 'STD', position: 0 }, { sku: 'SP-1 050', measure: '0,50', position: 1 }] } },
      })
    ).id;
    const protocol = await db.shootProtocol.create({
      data: { accountId, name: 'Subconjuntos', steps: { create: [{ title: 'Desde arriba', position: 0 }, { title: 'Lateral', position: 1 }] } },
      include: { steps: { orderBy: { position: 'asc' } } },
    });
    // Las corregidas son de 0,50. El canal las tiene en las dos publicaciones, junto con una foto vieja.
    await corrected('arriba', OVER, protocol.steps[0].id, ARRIBA);
    await corrected('lateral', OVER, protocol.steps[1].id, LATERAL);
    channel['https://ml/A.webp'] = await shot(ARRIBA, 1200, 'webp');
    channel['https://ml/L.webp'] = await shot(LATERAL, 1200, 'webp');
    channel['https://ml/C.webp'] = await shot(CAJA, 1200, 'webp');
    overId = (await db.publication.create({ data: { productId, storeId, externalId: 'MLA050', title: 'Sub 0,50', variantKey: OVER, channelCopy: { create: copy(['C', 'A', 'L'], 'SP-1 050') } } })).id;
    stdId = (await db.publication.create({ data: { productId, storeId, externalId: 'MLASTD', title: 'Sub STD', variantKey: STD, channelCopy: { create: copy(['A', 'L'], 'SP-1 STD') } } })).id;
  });

  const copyOf = (id: string) => db.channelCopy.findUniqueOrThrow({ where: { publicationId: id } });

  it('reconoce las de su medida, guarda el código y no vuelve a comparar', async () => {
    const preview = await findCorrectedPhotosInChannel(db, { budgetMs: 30_000, loaders, dryRun: true });
    expect(preview.found.map((f) => [f.externalId, f.photoId, f.editId]).sort((a, b) => a[1]!.localeCompare(b[1]!))).toEqual([
      ['MLA050', 'A', edits.arriba],
      ['MLA050', 'L', edits.lateral],
    ]);
    expect((await copyOf(overId)).photoOrigins).toEqual({});

    const r = await findCorrectedPhotosInChannel(db, { budgetMs: 30_000, loaders });
    expect(r.found).toHaveLength(2);
    expect(r.scores.find((s) => s.photoId === 'C' && s.externalId === 'MLA050')?.why).toBe('No se parece a ninguna corregida.');
    const over = await copyOf(overId);
    expect(over.photoOrigins).toEqual({ A: edits.arriba, L: edits.lateral });
    expect([...(over.photoFound as string[])].sort()).toEqual(['A', 'L']);
    // En la STD las fotos son de 0,50: no se reconoce nada, y lo dice.
    expect((await copyOf(stdId)).photoOrigins).toEqual({});
    expect(r.scores.filter((s) => s.externalId === 'MLASTD').map((s) => s.why)).toEqual(['Es una foto corregida de otra medida.', 'Es una foto corregida de otra medida.']);

    // La revisión de multimedia ya las cuenta en el canal, solo en su medida.
    const rows = await mediaAudit(db, { accountId, productIds: [productId] });
    expect(rows.find((x) => x.measure === '0,50')).toMatchObject({ protocolPhotos: 2, inChannel: 2, oldPhotos: ['C'] });
    expect(rows.find((x) => x.measure === 'STD')).toMatchObject({ protocolPhotos: 0, inChannel: 0 });

    // Otra vuelta sin cambios: no baja nada.
    loads = 0;
    const again = await findCorrectedPhotosInChannel(db, { budgetMs: 30_000, loaders });
    expect(again).toMatchObject({ found: [], checked: 0 });
    expect(loads).toBe(0);
  });

  it('dos corregidas casi iguales: no elige', async () => {
    const steps = await db.shootStep.findMany({ orderBy: { position: 'asc' } });
    await corrected('arriba-otra', OVER, steps[0].id, { ...ARRIBA, x: 0.505 });
    const r = await findCorrectedPhotosInChannel(db, { budgetMs: 30_000, loaders, publicationIds: [overId] });
    expect(r.found.map((f) => f.photoId)).toEqual(['L']);
    expect(r.scores.find((s) => s.photoId === 'A')?.why).toBe('Se parece a dos corregidas por igual.');
  });
});
