import type { PrismaClient } from '@/generated/prisma/client';
import { getChannelAdapter } from '@/channels';
import { attributeDiff, fieldState, fingerprint, isOldAttributesPrint, parseFingerprints } from '@/domain/channel-sync';
import { findField, normalizeText } from '@/domain/catalog-data';
import { parseNameValueList } from '@/domain/name-value';
import { optionKey } from '@/domain/product-options';
import type { PipelineStatus, PipelineStep } from '@/generated/prisma/enums';
import { loadSavedCategories } from '@/lib/catalog-categories';

// Las publicaciones con algún dato de catálogo cargado en la app distinto del
// leído del canal, sin contar los datos internos del canal ni las unidades, con
// cada campo y en qué está la diferencia. Solo lee. Recibe la base por parámetro.

type Db = PrismaClient;

export type DifferenceState = 'por subir' | 'para elegir' | 'llega del canal' | 'sin estado';

export type CatalogDifference = {
  id: string;
  externalId: string | null;
  title: string | null;
  productId: string;
  productName: string;
  brand: string | null;
  productType: string | null;
  measure: string | null;
  pipelineStatus: PipelineStatus;
  pipelineStep: PipelineStep | null;
  state: DifferenceState;
  // Cada campo distinto: el código del campo en el canal si se conoce, su nombre, y el valor de cada lado.
  fields: { id: string | null; name: string; app: string | null; channel: string | null }[];
  // Lo que tiene el canal y la app no: no cuenta como campo distinto, pero explica por qué puede estar para elegir.
  onlyInChannel: { id: string | null; name: string; value: string }[];
};

export type DifferenceFilters = { state?: DifferenceState[]; pipeline?: PipelineStatus[]; field?: string; brand?: string[]; productType?: string[] };

function attributeIds(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const v = value as { id?: unknown } | null;
    if (v && typeof v.id === 'string') out[key] = v.id;
  }
  return out;
}

export async function listCatalogDifferences(db: Db, accountId: string, filters: DifferenceFilters = {}): Promise<CatalogDifference[]> {
  const rows = await db.publication.findMany({
    where: { product: { accountId }, channelStatus: { notIn: ['CLOSED', 'DELETED'] }, channelCopy: { is: { missingSince: null } } },
    select: {
      id: true,
      externalId: true,
      title: true,
      attributes: true,
      variantKey: true,
      pipelineStatus: true,
      pipelineStep: true,
      productId: true,
      product: { select: { name: true, brand: true, productType: true, variants: { select: { sku: true, measure: true } } } },
      store: { select: { channel: { select: { kind: true, name: true } } } },
      channelCopy: { select: { attributes: true, fingerprints: true, agreed: true, attributeIds: true, categoryId: true } },
    },
    orderBy: [{ product: { name: 'asc' } }, { externalId: 'asc' }],
  });
  for (const kind of new Set(rows.map((r) => r.store.channel.kind))) await loadSavedCategories(db, kind);
  const out: CatalogDifference[] = [];
  const brands = new Set((filters.brand ?? []).map(optionKey));
  const types = new Set((filters.productType ?? []).map(optionKey));
  const wantedField = filters.field ? normalizeText(filters.field) : null;
  for (const r of rows) {
    const copy = r.channelCopy!;
    const app = parseNameValueList(r.attributes);
    const channel = parseNameValueList(copy.attributes);
    const diff = attributeDiff(app, channel);
    if (diff.changed.length + diff.added.length === 0) continue;
    const adapter = getChannelAdapter(r.store.channel.kind, r.store.channel.name);
    const formFields = copy.categoryId ? (adapter.catalog?.category(copy.categoryId)?.fields ?? []) : [];
    const ids = attributeIds(copy.attributeIds);
    const idOf = (name: string) => ids[normalizeText(name)] ?? findField(formFields, name)?.id ?? null;
    const prints = parseFingerprints(copy.fingerprints);
    const agreed = parseFingerprints(copy.agreed);
    const raw = isOldAttributesPrint(prints.attributes) || isOldAttributesPrint(agreed.attributes) ? 'same' : fieldState(fingerprint('attributes', app), prints.attributes ?? '', agreed.attributes);
    const state: DifferenceState = raw === 'draft' ? 'por subir' : raw === 'choose' ? 'para elegir' : raw === 'incoming' ? 'llega del canal' : 'sin estado';
    const fields = [
      ...diff.changed.map((c) => ({ id: idOf(c.name), name: c.name, app: c.to, channel: c.from })),
      ...diff.added.map((a) => ({ id: idOf(a.name), name: a.name, app: a.value, channel: null })),
    ];
    // La medida: la que tiene elegida, o la única del producto.
    const measure = r.variantKey?.match(/(?:^| )medida:(\S+)/)?.[1] ?? (r.product.variants.length === 1 ? r.product.variants[0].measure : null);
    const row: CatalogDifference = {
      id: r.id,
      externalId: r.externalId,
      title: r.title,
      productId: r.productId,
      productName: r.product.name,
      brand: r.product.brand,
      productType: r.product.productType,
      measure,
      pipelineStatus: r.pipelineStatus,
      pipelineStep: r.pipelineStatus === 'IN_PIPELINE' ? r.pipelineStep : null,
      state,
      fields,
      onlyInChannel: diff.removed.map((a) => ({ id: idOf(a.name), name: a.name, value: a.value })),
    };
    if (filters.state?.length && !filters.state.includes(state)) continue;
    if (filters.pipeline?.length && !filters.pipeline.includes(r.pipelineStatus)) continue;
    if (brands.size > 0 && !(r.product.brand && brands.has(optionKey(r.product.brand)))) continue;
    if (types.size > 0 && !(r.product.productType && types.has(optionKey(r.product.productType)))) continue;
    if (wantedField && !fields.some((f) => (f.id && normalizeText(f.id) === wantedField) || normalizeText(f.name) === wantedField)) continue;
    out.push(row);
  }
  return out;
}

/** La familia de una diferencia: el producto y la medida. */
export const differenceGroup = (d: CatalogDifference) => `${d.productId}:${d.measure ?? ''}`;

export type DifferenceSummary = {
  publications: number;
  families: number;
  byState: Record<string, number>;
  byPipeline: Record<string, number>;
  byField: { id: string | null; name: string; publications: number; families: number }[];
};

export function summarizeDifferences(list: CatalogDifference[], pipelineLabel: (d: CatalogDifference) => string): DifferenceSummary {
  const count = (key: (d: CatalogDifference) => string) => {
    const m: Record<string, number> = {};
    for (const d of list) m[key(d)] = (m[key(d)] ?? 0) + 1;
    return m;
  };
  const fields = new Map<string, { id: string | null; name: string; pubs: Set<string>; groups: Set<string> }>();
  for (const d of list) {
    for (const f of d.fields) {
      const key = f.id ?? normalizeText(f.name);
      const row = fields.get(key) ?? { id: f.id, name: f.name, pubs: new Set<string>(), groups: new Set<string>() };
      row.pubs.add(d.id);
      row.groups.add(differenceGroup(d));
      fields.set(key, row);
    }
  }
  return {
    publications: list.length,
    families: new Set(list.map(differenceGroup)).size,
    byState: count((d) => d.state),
    byPipeline: count(pipelineLabel),
    byField: [...fields.values()].map((f) => ({ id: f.id, name: f.name, publications: f.pubs.size, families: f.groups.size })).sort((a, b) => b.publications - a.publications),
  };
}
