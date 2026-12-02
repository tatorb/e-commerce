import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import { mediaAudit } from '@/lib/media-audit';
import { loadMediaSources } from '@/lib/media';
import { chooseSharedTextImage, loadTextImageStep, saveTextImage } from '@/lib/text-images/step';

// La imagen con texto es de la medida: la principal y sus formas de cobro la
// comparten. Con dos distintas no se elige sola. Datos inventados.

const url = process.env.TEST_DATABASE_URL;

describe.skipIf(!url)('la imagen con texto de una forma de cobro', () => {
  const db = new PrismaClient({ adapter: new PrismaPg({ connectionString: url! }) });
  let accountId = '';
  let mainId = '';
  let optionId = '';
  let otherId = '';
  let textId = '';

  afterAll(async () => {
    await db.$disconnect();
  });

  const copy = () => ({ readAt: new Date(), status: 'ACTIVE' as const, photos: ['https://ml/F1.jpg'], photoIds: ['F1'], variations: [], details: {} });
  const piece = (publicationId: string, motor: string) =>
    db.textImage.create({
      data: { accountId, content: { MOTOR: motor }, slot: 1, pngRef: `https://deposito/${motor}.png`, pngAt: new Date('2026-11-13T10:00:00Z'), publications: { create: { publicationId } } },
    });

  beforeEach(async () => {
    await db.$executeRawUnsafe('TRUNCATE text_images, channel_copies, publications, products, stores, channels, accounts CASCADE');
    const channel = await db.channel.create({ data: { kind: 'MERCADOLIBRE', name: 'Mercado Libre' } });
    accountId = (await db.account.create({ data: { slug: 'prueba', name: 'Prueba' } })).id;
    const storeId = (await db.store.create({ data: { accountId, channelId: channel.id, name: 'TIENDA' } })).id;
    const productId = (await db.product.create({ data: { accountId, name: 'Subconjunto SP-1' } })).id;
    mainId = (await db.publication.create({ data: { productId, storeId, externalId: 'MLA1', title: 'Sub', channelCopy: { create: copy() } } })).id;
    optionId = (await db.publication.create({ data: { productId, storeId, externalId: 'MLA2', title: 'Sub', mainOptionId: mainId, channelCopy: { create: copy() } } })).id;
    otherId = (await db.publication.create({ data: { productId, storeId, externalId: 'MLA3', title: 'Sub', mainOptionId: mainId, channelCopy: { create: copy() } } })).id;
    // La imagen con texto se cargó en una forma de cobro, no en la principal.
    textId = (await piece(optionId, 'Fiat 128')).id;
  });

  it('la principal y las demás formas de cobro la comparten', async () => {
    const step = await loadTextImageStep(db, { accountId, publicationId: mainId });
    expect(step).toMatchObject({ saved: true, sharedInMeasure: 3, conflicts: [], content: { MOTOR: 'Fiat 128' } });
    expect(step.png?.id).toBe(textId);
    // En multimedia: está para elegir y va segunda al armar como el protocolo.
    for (const id of [mainId, otherId]) {
      const m = await loadMediaSources(db, accountId, id);
      expect(m.available.text.map((t) => t.key)).toEqual([`texto:${textId}`]);
      expect(m.protocolTexts.map((t) => [t.item.key, t.place])).toEqual([[`texto:${textId}`, 2]]);
      expect(m.textConflicts).toEqual([]);
    }
    // Guardar desde la principal cambia la misma pieza, y queda en las tres.
    await saveTextImage(db, { accountId, publicationId: mainId, content: { MOTOR: 'Fiat 128 1300' }, userId: null });
    expect(await db.textImage.count()).toBe(1);
    expect((await db.publicationTextImage.findMany({ where: { textImageId: textId } })).map((l) => l.publicationId).sort()).toEqual([mainId, optionId, otherId].sort());
  });

  it('con dos distintas en la medida avisa cuál queda y no elige sola', async () => {
    const second = await piece(otherId, 'Fiat 147');
    // La principal no tiene ninguna: no le queda ninguna.
    const step = await loadTextImageStep(db, { accountId, publicationId: mainId });
    expect(step.saved).toBe(false);
    expect(step.conflicts).toHaveLength(1);
    expect(step.conflicts[0]).toContain('la de MLA2 y la de MLA3');
    expect(step.conflicts[0]).toContain('Acá no queda ninguna');
    const m = await loadMediaSources(db, accountId, mainId);
    expect(m.available.text).toEqual([]);
    expect(m.textConflicts).toHaveLength(1);
    // Cada forma de cobro sigue con la suya, y lo dice.
    const own = await loadTextImageStep(db, { accountId, publicationId: otherId });
    expect(own.png?.id).toBe(second.id);
    expect(own.conflicts[0]).toContain('Acá queda la de MLA3');
    const rows = await mediaAudit(db, { accountId });
    expect(rows[0].textImage).toMatchObject({ exists: true, conflict: true });

    // Se elige la de MLA3 para toda la medida.
    expect(await chooseSharedTextImage(db, { accountId, publicationId: mainId, fromPublicationId: otherId })).toEqual({ kept: second.id, removed: 1 });
    for (const id of [mainId, optionId, otherId]) {
      const s = await loadTextImageStep(db, { accountId, publicationId: id });
      expect(s.png?.id).toBe(second.id);
      expect(s.conflicts).toEqual([]);
    }
    expect((await mediaAudit(db, { accountId }))[0].textImage.conflict).toBeUndefined();
  });
});
