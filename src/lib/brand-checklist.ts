import type { PrismaClient } from '@/generated/prisma/client';
import { checklistRow, type ChecklistRow } from '@/domain/brand-checklist';
import { normalizeTitle } from '@/domain/pipeline';
import { optionKey } from '@/domain/product-options';
import { attributeDiff } from '@/domain/channel-sync';
import { parseNameValueList } from '@/domain/name-value';
import { parseWarranty, type Warranty } from '@/domain/warranty';
import { loadedVehicleCount } from '@/lib/compatibility-gap';
import { measuresOf, soleMeasureOf } from '@/lib/media';

// El checklist de una marca o de un tipo de producto: una fila por producto y
// medida publicada, con lo que tiene hecho. Solo lee. Recibe la base por
// parámetro para poder probarlo.

type Db = PrismaClient;

export type ChecklistLine = {
  productId: string;
  product: string;
  brand: string | null;
  measure: string | null;
  // La principal de la medida, y todas sus publicaciones.
  main: { id: string; externalId: string | null };
  codes: string[];
  // Los pasos que figuran salteados en el historial de la principal.
  skipped: string[];
  // La garantía definida a propósito en la publicación (null: nadie la eligió) y la del canal.
  appWarranty: Warranty | null;
  channelWarranty: Warranty | null;
  row: ChecklistRow;
};

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const flat = (s: string | null | undefined) => (s ?? '').replace(/\s+/g, ' ').trim();
const DEFAULT_MIN_PHOTOS = 6;

/** El checklist de las medidas publicadas de esa marca o de ese tipo de producto. Las finalizadas y eliminadas no cuentan. */
export async function brandChecklist(db: Db, args: { accountId: string; brand?: string; productType?: string }): Promise<ChecklistLine[]> {
  const candidates = await db.product.findMany({ where: { accountId: args.accountId }, select: { id: true, brand: true, productType: true } });
  const brand = args.brand ? optionKey(args.brand) : null;
  const type = args.productType ? optionKey(args.productType) : null;
  const productIds = candidates.filter((p) => (!brand || (p.brand !== null && optionKey(p.brand) === brand)) && (!type || (p.productType !== null && optionKey(p.productType) === type))).map((p) => p.id);
  if (productIds.length === 0) return [];
  const pubs = await db.publication.findMany({
    where: { productId: { in: productIds }, externalId: { not: null }, channelStatus: { notIn: ['CLOSED', 'DELETED', 'UNPUBLISHED'] } },
    orderBy: { createdAt: 'asc' },
    select: {
      id: true,
      externalId: true,
      title: true,
      description: true,
      faq: true,
      media: true,
      attributes: true,
      warranty: true,
      installments: true,
      channelStatus: true,
      pipelineStatus: true,
      variantKey: true,
      mainOptionId: true,
      productId: true,
      store: { select: { channelId: true } },
      product: {
        select: {
          name: true,
          brand: true,
          variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } },
          research: { select: { manufacturerText: true } },
          promotion: { select: { mode: true } },
          _count: { select: { compatibilities: true } },
        },
      },
      channelCopy: { select: { title: true, description: true, attributes: true, installments: true, status: true, statusBlocked: true, warranty: true, photoIds: true, hasVideo: true, variations: true, details: true, missingSince: true } },
      compatibility: { select: { vehicles: true } },
      pipelineMovements: { orderBy: { enteredAt: 'asc' }, select: { step: true, enteredAt: true, exitKind: true } },
      titleApprovals: { orderBy: { createdAt: 'desc' }, take: 1, select: { outcome: true, title: true } },
      syncChanges: { where: { kind: 'SENT', field: { in: ['description', 'photos'] } }, select: { field: true, createdAt: true } },
      _count: { select: { priceDecisions: true } },
      textImages: { where: { channelPhotoId: { not: null } }, select: { textImageId: true } },
      clips: { where: { uploadedAt: { not: null } }, select: { videoId: true } },
    },
  });
  const rules = await db.standardRule.findMany({ where: { accountId: args.accountId, check: 'min_photos', active: true }, select: { channelId: true, params: true } });
  const minOf = (channelId: string) => {
    const p = rules.find((r) => r.channelId === channelId)?.params as { min?: unknown } | undefined;
    return typeof p?.min === 'number' && p.min >= 1 ? p.min : DEFAULT_MIN_PHOTOS;
  };
  // Una fila por producto y medida: la principal y sus formas de cobro.
  const groups = new Map<string, { measure: string | null; pubs: typeof pubs }>();
  for (const p of pubs) {
    const measures = measuresOf(p.product.variants);
    const copy = p.channelCopy && !p.channelCopy.missingSince ? p.channelCopy : null;
    const sole = measures.length >= 2 ? soleMeasureOf(measures, copy, p.variantKey) : null;
    const key = `${p.productId}|${sole?.key ?? ''}`;
    const g = groups.get(key) ?? { measure: sole?.label ?? (measures.length === 1 ? measures[0].measure : null), pubs: [] };
    g.pubs.push(p);
    groups.set(key, g);
  }
  const out: ChecklistLine[] = [];
  for (const g of groups.values()) {
    const statusOf = (p: (typeof pubs)[number]) => p.channelCopy?.status ?? p.channelStatus;
    const live = g.pubs.filter((p) => statusOf(p) === 'ACTIVE' && !p.channelCopy?.statusBlocked);
    // La principal: la que no es opción de otra; si hay varias, la activa.
    const heads = g.pubs.filter((p) => p.mainOptionId === null);
    const main = heads.find((p) => statusOf(p) === 'ACTIVE') ?? heads[0] ?? g.pubs[0];
    const copy = main.channelCopy;
    const entered = main.pipelineMovements[0]?.enteredAt ?? null;
    const sentAfter = (field: string) => entered !== null && main.syncChanges.some((c) => c.field === field && c.createdAt >= entered);
    const approval = main.titleApprovals[0] ?? null;
    const sameTitle = (a: string | null | undefined, b: string | null | undefined) => {
      const [x, y] = [normalizeTitle(a), normalizeTitle(b)];
      // El título del canal puede no llevar la medida, o llevarla: sigue siendo el mismo.
      return x !== '' && y !== '' && (x === y || x.startsWith(`${y} `) || y.startsWith(`${x} `));
    };
    const research = main.product.research;
    const lines = main.product._count.compatibilities;
    const channelWarranty = parseWarranty(copy?.warranty);
    const appWarranty = parseWarranty(main.warranty);
    // Los datos de catálogo de la app contra los leídos del canal, sin contar los internos del canal ni las unidades.
    const diff = copy ? attributeDiff(parseNameValueList(main.attributes), parseNameValueList(copy.attributes)) : null;
    const sameCatalog = diff !== null && diff.changed.length + diff.added.length === 0;
    const row = checklistRow({
      active: statusOf(main) === 'ACTIVE' && !copy?.statusBlocked,
      livePlans: live.map((p) => p.channelCopy?.installments ?? p.installments),
      // La investigación del fabricante cargada y los datos de catálogo iguales a los del canal. La competencia no cuenta.
      info: flat(research?.manufacturerText) !== '' && sameCatalog,
      title: approval !== null && (approval.outcome === 'KEPT' || sameTitle(approval.title, copy?.title ?? main.title)),
      compatibilities: lines === 0 ? null : g.pubs.some((p) => p.compatibility && loadedVehicleCount(p.compatibility.vehicles) > 0),
      description: flat(main.description) !== '' && flat(main.description) === flat(copy?.description) && sentAfter('description'),
      qa: flat(main.faq) !== '',
      price: main._count.priceDecisions > 0,
      promotions: Boolean(main.product.promotion?.mode),
      media: main.media !== null || sentAfter('photos'),
      photos: strings(copy?.photoIds).length,
      minPhotos: minOf(main.store.channelId),
      textImages: main.textImages.length,
      clip: g.pubs.some((p) => p.clips.length > 0 || p.channelCopy?.hasVideo),
      appWarranty,
      channelWarranty,
      corrected: main.pipelineStatus === 'CORRECTED',
    });
    out.push({
      productId: main.productId,
      product: main.product.name,
      brand: main.product.brand,
      measure: g.measure,
      main: { id: main.id, externalId: main.externalId },
      codes: g.pubs.map((p) => p.externalId!).filter(Boolean),
      skipped: [...new Set(main.pipelineMovements.filter((m) => m.exitKind === 'SKIPPED').map((m) => m.step))],
      appWarranty,
      channelWarranty,
      row,
    });
  }
  return out.sort((a, b) => a.product.localeCompare(b.product, 'es') || (a.measure ?? '').localeCompare(b.measure ?? '', 'es', { numeric: true }));
}
