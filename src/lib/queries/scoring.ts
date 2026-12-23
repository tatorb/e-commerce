import { PLAN_SELECT, productStockUnits } from '@/lib/stock-plan';
import { prisma } from '@/lib/db';
import { unitsLast90 } from '@/lib/sales/units';
import { productCode } from '@/lib/publication-facts';
import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { getChannelAdapter } from '@/channels';
import { faceSummary, faceValues, fingerprintsOf } from '@/domain/channel-sync';
import { LATEST_MEASUREMENTS, latestMetrics } from '@/domain/measurements';
import { parseVariations } from '@/domain/media';
import { channelQuantities, totalQuantity } from '@/domain/quantities';
import { resolveTitleLock } from '@/domain/title-lock';
import { FAMILY_LOCK_SELECT, OPTIONS_LOCK_SELECT, titleLockFromData } from '@/lib/family-lock';
import { measuresOf } from '@/lib/media';
import { scorePublication, type RuleConfig, type ScoreResult } from '@/domain/standard';
import { toScoreInput } from './score-input';
import { newVideoOf } from '@/domain/new-media';
import { newPhotosOfProduct } from '@/domain/media-audit';
import { mediaAudit } from '@/lib/media-audit';

export { toScoreInput } from './score-input';

// Arma lo que necesita el puntaje y lo calcula. El puntaje no se guarda:
// se calcula cada vez, con las reglas y los datos de ese momento.

export async function loadRulesByChannel(accountId: string, db: PrismaClient = prisma): Promise<Map<string, RuleConfig[]>> {
  const rules = await db.standardRule.findMany({
    where: { accountId },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
  });
  const byChannel = new Map<string, RuleConfig[]>();
  for (const r of rules) {
    const list = byChannel.get(r.channelId) ?? [];
    list.push(r);
    byChannel.set(r.channelId, list);
  }
  return byChannel;
}

/**
 * Solo el puntaje de una publicación, con las mismas reglas y los mismos datos que la lista de Publicaciones,
 * sin armar todo lo demás que muestra la lista. Null: la publicación no es de la cuenta. Con rules, no las vuelve a leer.
 */
export async function scoreOfPublication(accountId: string, publicationId: string, db: PrismaClient = prisma, rules?: Map<string, RuleConfig[]>): Promise<number | null> {
  const [byChannel, p] = await Promise.all([
    rules ? Promise.resolve(rules) : loadRulesByChannel(accountId, db),
    db.publication.findFirst({
      where: { id: publicationId, product: { accountId } },
      select: {
        title: true,
        description: true,
        attributes: true,
        warranty: true,
        store: { select: { channelId: true } },
        measurements: { orderBy: { takenAt: 'desc' }, take: LATEST_MEASUREMENTS, select: { takenAt: true, metrics: true } },
        channelCopy: { select: { warranty: true } },
        product: {
          select: {
            warranty: true,
            kitContents: true,
            partNumber: true,
            specs: true,
            variants: { select: { measure: true, sku: true }, orderBy: { position: 'asc' } },
            compatibilities: { select: { vehicleBrand: true, model: true, engine: true } },
            assets: { select: { kind: true } },
          },
        },
      },
    }),
  ]);
  if (!p) return null;
  return scorePublication(byChannel.get(p.store.channelId) ?? [], toScoreInput(p.product, p)).score;
}

export type ScoredPublication = Awaited<ReturnType<typeof listScoredPublications>>[number];

export async function listScoredPublications(
  accountId: string,
  where: Prisma.PublicationWhereInput = {},
  db: PrismaClient = prisma,
) {
  const [rules, publications] = await Promise.all([
    loadRulesByChannel(accountId, db),
    db.publication.findMany({
      where: { ...where, product: { accountId } },
      select: {
        id: true,
        title: true,
        description: true,
        attributes: true,
        media: true,
        price: true,
        installments: true,
        discount: true,
        quantities: true,
      warranty: true,
        externalId: true,
        url: true,
        channelStatus: true,
        stage: true,
        publishHeldWhy: true,
        publishHeldAt: true,
        pipelineStatus: true,
        pipelineStep: true,
        variantKey: true,
        unitsPerSale: true,
        familyId: true,
        mainOptionId: true,
        // La principal de la medida y sus otras opciones de venta: el código, y sus ventas para el candado del título.
        mainOption: { select: { ...OPTIONS_LOCK_SELECT.mainOption.select, externalId: true } },
        saleOptions: OPTIONS_LOCK_SELECT.saleOptions,
        pipelineRemoval: true,
        titleLockedManual: true,
        updatedAt: true,
        store: { select: { name: true, channelId: true, channel: { select: { kind: true, name: true } } } },
        measurements: { orderBy: { takenAt: 'desc' }, take: LATEST_MEASUREMENTS, select: { takenAt: true, metrics: true } },
        // La familia de medidas: su principal, sus medidas y sus ventas, para el candado del título.
        family: {
          select: {
            leadId: true,
            ...FAMILY_LOCK_SELECT.select,
            members: { select: { ...FAMILY_LOCK_SELECT.select.members.select, variantKey: true, externalId: true, mainOptionId: true } },
          },
        },
        channelCopy: {
          select: {
            fingerprints: true,
            agreed: true,
            rejections: true,
            missingSince: true,
            price: true,
            installments: true,
            discount: true,
            quantity: true,
            warranty: true,
            variations: true,
            stockInChannel: true,
            closedByChannel: true,
            statusReason: true,
            flex: true,
          },
        },
        product: {
          select: {
            id: true,
            name: true,
            kind: true,
            productType: true,
            brand: true,
            warranty: true,
            kitContents: true,
            partNumber: true,
            specs: true,
            variants: { select: { measure: true, sku: true }, orderBy: { position: 'asc' } },
            compatibilities: { select: { vehicleBrand: true, model: true, engine: true } },
            assets: { select: { kind: true } },
          },
        },
      },
    }),
  ]);

  // Las ventas de 90 días salen de las ventas leídas del canal; si la tienda todavía no las tiene, del dato importado.
  const units = await unitsLast90(db, publications.map((p) => p.id));
  // Las que venden de a varias unidades: el stock del producto en su unidad, para mostrar "22 juegos (88 unidades)".
  const packed = publications.filter((p) => p.unitsPerSale > 1).map((p) => p.id);
  const stockUnits = new Map(
    packed.length > 0 ? (await db.publication.findMany({ where: { id: { in: packed } }, select: PLAN_SELECT })).map((r) => [r.id, productStockUnits(r)] as const) : [],
  );
  // Fotos nuevas y video nuevo: lo corregido en el paso Fotos y lo editado en Videos, por producto.
  const [audit, uploadedClips, editedVideos] = await Promise.all([
    mediaAudit(db, { accountId }),
    db.publicationClip.findMany({ where: { uploadedAt: { not: null }, publication: { product: { accountId } } }, select: { publication: { select: { productId: true } } } }),
    db.productVideo.findMany({
      where: { product: { accountId }, goneAt: null, editedBy: { status: { in: ['REVIEW', 'APPROVED'] } } },
      select: { productId: true },
      distinct: ['productId'],
    }),
  ]);
  // Las fotos nuevas, por producto: mirando cada medida publicada.
  const byProduct = new Map<string, { protocolPhotos: number; inChannel: number }[]>();
  for (const r of audit) byProduct.set(r.productId, [...(byProduct.get(r.productId) ?? []), r]);
  const withUploadedClip = new Set(uploadedClips.map((c) => c.publication.productId));
  const withEdited = new Set(editedVideos.map((v) => v.productId));
  return publications.map((p) => {
    const result: ScoreResult = scorePublication(rules.get(p.store.channelId) ?? [], toScoreInput(p.product, p));
    const metrics = latestMetrics(p.measurements);
    const channel = getChannelAdapter(p.store.channel.kind, p.store.channel.name);
    const copy = p.channelCopy && !p.channelCopy.missingSince ? p.channelCopy : null;
    const app = faceValues(p);
    const faces = faceSummary(fingerprintsOf(app), copy);
    const lines = copy ? channelQuantities(copy.quantity, parseVariations(copy.variations)) : null;
    // Las medidas que vende, en el orden de la ficha: las de su familia, la suya, o si no se
    // sabe cuál vende, todas las del producto.
    const productMeasures = measuresOf(p.product.variants);
    const sold = p.family ? p.family.members.map((m) => m.variantKey) : p.variantKey ? [p.variantKey] : null;
    const selling = sold ? productMeasures.filter((m) => sold.includes(m.key)) : productMeasures;
    // Un solo SKU sin nombre de medida no es una medida: sería repetir el código.
    const measures = selling.length === 1 && !selling[0].measure ? [] : selling.map((m) => m.label);
    return {
      id: p.id,
      title: p.title,
      productId: p.product.id,
      productName: p.product.name,
      partNumber: p.product.partNumber?.trim() || null,
      externalId: p.externalId,
      url: p.url,
      skus: p.product.variants.map((v) => v.sku).filter((s): s is string => Boolean(s)),
      // El código con que se nombra el producto, por ejemplo SP-808.
      code: productCode(p.product),
      storeName: p.store.name,
      channelName: channel.name,
      channelAccent: channel.accent,
      channelStatus: p.channelStatus,
      // Si la finalizó el canal por sus políticas, y el motivo del estado que da el canal.
      closedByChannel: copy?.closedByChannel ?? false,
      statusReason: copy?.statusReason ?? null,
      // Sin publicar a propósito, con su familia ya corregida: por qué.
      publishHeld: p.publishHeldAt && !p.externalId ? (p.publishHeldWhy ?? 'Pendiente.') : null,
      stage: p.stage,
      pipelineStatus: p.pipelineStatus,
      pipelineStep: p.pipelineStep,
      pipelineRemoval: p.pipelineRemoval,
      titleLock: resolveTitleLock(titleLockFromData(channel, p), p.titleLockedManual, Boolean(p.externalId)),
      // La familia de medidas: la principal, que la representa en el tablero, y cuántas medidas tiene.
      familyLeadId: p.family?.leadId ?? null,
      familyId: p.familyId,
      // Si es otra opción de venta de una medida: el código de la principal. Null: es la principal o la única.
      mainOptionId: p.mainOptionId,
      mainOptionCode: p.mainOption ? (p.mainOption.externalId ?? 'sin publicar') : null,
      // Las otras opciones de venta de una medida no cuentan como otra medida.
      familySize: p.family?.members.filter((m) => !m.mainOptionId).length ?? 0,
      // Los códigos de las otras medidas de su familia: la tarjeta del tablero se encuentra por cualquiera.
      familyCodes: p.family?.members.map((m) => m.externalId).filter((c): c is string => Boolean(c)) ?? [],
      measures,
      // La medida de esta publicación. Sin saber cuál vende, la del producto si tiene una sola.
      measure: p.variantKey ? (productMeasures.find((m) => m.key === p.variantKey)?.label ?? null) : productMeasures.length === 1 ? productMeasures[0].measure : null,
      // La marca del repuesto, de la ficha.
      brand: p.product.brand?.trim() || null,
      productType: p.product.productType?.trim() || null,
      kind: p.product.kind,
      visits: typeof metrics.visits_90d === 'number' ? metrics.visits_90d : null,
      sales: units.get(p.id) ?? (typeof metrics.sales_90d === 'number' ? metrics.sales_90d : null),
      score: result.score,
      missing: result.missing,
      // Cómo está frente a lo que se leyó del canal.
      sync: { read: copy !== null, draft: faces.draft.length > 0, choose: faces.choose.length > 0, rejected: faces.rejected.length > 0 },
      stock: copy?.quantity ?? null,
      // Si ofrece Envíos Flex. Null: el canal no lo dice.
      flex: copy?.flex ?? null,
      // Si lo corregido en Fotos y lo editado en Videos ya está en el canal.
      newPhotos: newPhotosOfProduct(byProduct.get(p.product.id) ?? []),
      newVideo: newVideoOf({ uploaded: withUploadedClip.has(p.product.id), edited: withEdited.has(p.product.id) }),
      // La cantidad: la del canal, la que falta subir y en cuántas medidas.
      quantity: {
        channel: copy?.quantity ?? null,
        draft: app.quantity ? totalQuantity(app.quantity) : null,
        measures: lines?.length ?? 0,
        inChannel: copy?.stockInChannel ?? false,
        // De a cuántas unidades del stock vende y, si son varias, el stock del producto en su unidad.
        unitsPerSale: p.unitsPerSale,
        stockUnits: stockUnits.get(p.id) ?? null,
      },
    };
  });
}
