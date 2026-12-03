import type { PrismaClient } from '@/generated/prisma/client';
import { campaignText } from '@/lib/channel-campaigns';
import { prisma } from '@/lib/db';
import { photoVariants } from '@/domain/media';
import { attributeDiff, channelFaceValues, faceSummary, faceValues, fingerprintsOf, priceFaceText, type FaceField, type FaceValues } from '@/domain/channel-sync';
import { quantityText, type QuantityLine } from '@/domain/quantities';
import { warrantyLabel, type Warranty } from '@/domain/warranty';
import { choiceExclusion } from '@/domain/sync-choices';
import { choiceExclusionSelect } from '@/lib/sync-choices';
import { parseNameValueList, type NameValue } from '@/domain/name-value';
import { parseRemovedAttributes, returnedAttributes } from '@/domain/removed-attributes';
import { getChannelListings } from '@/channels/listings';
import { getChannelPublisher } from '@/channels/publish';
import { getChannelAdapter } from '@/channels';
import { titleNotPushedText, titlesNotPushed } from '@/lib/title-push-state';
import { channelFichaOf, fichaChanges, type FichaChange } from '@/domain/catalog-data';
import type { PipelineRemoval, PipelineStatus, PipelineStep } from '@/generated/prisma/enums';

// Lo que muestra la pantalla Sincronización: cómo va la lectura de cada
// tienda, lo que hay que elegir y lo último que llegó del canal.

const RECENT_RUNS = 12;
const RECENT_CHANGES = 40;

export type ChoiceRow = {
  id: string;
  externalId: string | null;
  storeName: string;
  channelName: string;
  title: string | null;
  // Descartada del pipeline: lo de la app puede ser lo trabajado.
  worked: boolean;
  fields: { field: FaceField; app: string; channel: string }[];
};

function preview(field: FaceField, value: FaceValues[FaceField], other: FaceValues[FaceField]): string {
  if (field === 'photos') {
    const refs = (value as FaceValues['photos']) ?? [];
    const marked = refs.filter((r) => photoVariants(r).length > 0).length;
    const text = refs.length === 1 ? '1 foto' : `${refs.length} fotos`;
    return marked > 0 ? `${text}, ${marked} con medida propia` : text;
  }
  if (field === 'price' || field === 'installments' || field === 'discount') return priceFaceText(field, value as string | null);
  if (field === 'quantity') return quantityText(value as QuantityLine[] | null);
  if (field === 'warranty') return value ? warrantyLabel(value as Warranty) : '';
  if (field !== 'attributes') return ((value as string | null) ?? '').trim();
  // De los datos de catálogo, solo los que no coinciden.
  const theirs = new Map((other as NameValue[]).map((a) => [a.name.trim().toLowerCase(), a.value.trim()]));
  return (value as NameValue[])
    .filter((a) => theirs.get(a.name.trim().toLowerCase()) !== a.value.trim())
    .map((a) => `${a.name}: ${a.value}`)
    .join('\n');
}

/** Una publicación que la lectura no encontró en el canal: puede estar borrada allá o ser de otra cuenta. */
export type MissingRow = { id: string; externalId: string | null; title: string | null; storeName: string; channelName: string; since: Date };

/**
 * Lo que muestra Sincronización. Para no traer todos los textos del canal de
 * todas las publicaciones, primero compara las huellas y después trae lo leído
 * del canal solo de las que tienen algo para elegir.
 */
export async function loadSyncOverview(accountId: string, db: PrismaClient = prisma) {
  const [stores, runs, publications, changes] = await Promise.all([
    // Las que tienen conexión, aunque haya que volver a conectarlas.
    db.store.findMany({
      where: { accountId, connection: { isNot: null } },
      select: { id: true, name: true, channel: { select: { kind: true, name: true } }, connection: { select: { status: true } } },
      orderBy: { createdAt: 'asc' },
    }),
    db.channelSync.findMany({
      where: { store: { accountId } },
      orderBy: { startedAt: 'desc' },
      take: RECENT_RUNS,
      include: { user: { select: { name: true } }, store: { select: { name: true } } },
    }),
    db.publication.findMany({
      where: { product: { accountId }, channelCopy: { isNot: null } },
      select: {
        id: true,
        externalId: true,
        title: true,
        description: true,
        attributes: true,
        media: true,
        price: true,
        installments: true,
        discount: true,
        quantities: true,
        warranty: true,
        ...choiceExclusionSelect,
        store: { select: { name: true, channel: { select: { name: true } } } },
        // Solo las huellas: lo leído entero se trae después, de las que hay que elegir.
        familyId: true,
        removedAttributes: true,
        channelCopy: { select: { price: true, installments: true, discount: true, fingerprints: true, agreed: true, missingSince: true, attributes: true } },
      },
      orderBy: { externalId: 'asc' },
    }),
    db.channelSyncChange.findMany({
      where: { publication: { product: { accountId } } },
      orderBy: { createdAt: 'desc' },
      take: RECENT_CHANGES,
      include: { publication: { select: { id: true, title: true, externalId: true } }, user: { select: { name: true } } },
    }),
  ]);

  const pending: { p: (typeof publications)[number]; choose: FaceField[] }[] = [];
  const missing: MissingRow[] = [];
  let drafts = 0;
  let upToDate = 0;
  // Los datos de catálogo cargados en la app que son distintos de los del canal: cuántas publicaciones, y en qué está
  // cada una. Sin estado no tiene que haber ninguna: es una diferencia real que no figura ni por subir ni para elegir.
  const catalog = { total: 0, draft: 0, choose: 0, returned: [] as { id: string; externalId: string | null; title: string | null; names: string[] }[], stateless: [] as { id: string; externalId: string | null; title: string | null; familyId: string | null; fields: string[] }[] };
  for (const p of publications) {
    const copy = p.channelCopy!;
    if (copy.missingSince) {
      missing.push({ id: p.id, externalId: p.externalId, title: p.title, storeName: p.store.name, channelName: p.store.channel.name, since: copy.missingSince });
      continue;
    }
    const summary = faceSummary(fingerprintsOf(faceValues(p)), copy);
    const differs = attributeDiff(parseNameValueList(p.attributes), parseNameValueList(copy.attributes));
    // Lo que se borró a propósito y el canal volvió a poner.
    const back = returnedAttributes(parseRemovedAttributes(p.removedAttributes), parseNameValueList(copy.attributes));
    if (back.length > 0) catalog.returned.push({ id: p.id, externalId: p.externalId, title: p.title, names: back.map((b) => `${b.name}: ${b.value}`) });
    if (differs.changed.length + differs.added.length > 0 && p.channelStatus !== 'CLOSED' && p.channelStatus !== 'DELETED') {
      catalog.total++;
      if (summary.draft.includes('attributes')) catalog.draft++;
      else if (summary.choose.includes('attributes')) catalog.choose++;
      else catalog.stateless.push({ id: p.id, externalId: p.externalId, title: p.title, familyId: p.familyId, fields: [...differs.changed.map((c) => c.name), ...differs.added.map((a) => a.name)] });
    }
    if (summary.draft.length > 0) drafts++;
    if (summary.draft.length === 0 && summary.choose.length === 0) upToDate++;
    // Las del pipeline (con sus opciones de venta y su familia) y las finalizadas no van para elegir.
    if (summary.choose.length > 0 && !choiceExclusion(p)) pending.push({ p, choose: summary.choose });
  }

  // Lo leído del canal, solo de las que tienen algo para elegir.
  const copies = pending.length
    ? await db.channelCopy.findMany({
        where: { publicationId: { in: pending.map((x) => x.p.id) } },
        select: { publicationId: true, title: true, description: true, attributes: true, photos: true, photoIds: true, variations: true, price: true, installments: true, discount: true, quantity: true, warranty: true },
      })
    : [];
  const copyOf = new Map(copies.map((c) => [c.publicationId, c]));
  const toChoose: ChoiceRow[] = pending.flatMap(({ p, choose }) => {
    const copy = copyOf.get(p.id);
    if (!copy) return [];
    const app = faceValues(p);
    const channel = channelFaceValues(copy);
    return [
      {
        id: p.id,
        externalId: p.externalId,
        storeName: p.store.name,
        channelName: p.store.channel.name,
        title: p.title,
        worked: p.pipelineStatus !== 'UNTOUCHED',
        fields: choose.map((field) => ({ field, app: preview(field, app[field], channel[field]), channel: preview(field, channel[field], app[field]) })),
      },
    ];
  });
  missing.sort((a, b) => b.since.getTime() - a.since.getTime());

  return {
    stores: stores
      .filter((s) => getChannelListings(s.channel.kind) !== null)
      .map((s) => {
        const storeRuns = runs.filter((r) => r.storeId === s.id);
        return {
          id: s.id,
          name: s.name,
          channelName: s.channel.name,
          connected: s.connection?.status === 'ACTIVE',
          running: storeRuns.find((r) => r.status === 'RUNNING') ?? null,
          last: storeRuns.find((r) => r.status !== 'RUNNING') ?? null,
        };
      }),
    runs,
    toChoose,
    missing,
    drafts,
    upToDate,
    catalog,
    copies: publications.length,
    changes,
  };
}

export type SyncOverview = Awaited<ReturnType<typeof loadSyncOverview>>;

export type ToPushRow = {
  id: string;
  externalId: string | null;
  title: string | null;
  storeName: string;
  channelName: string;
  draft: FaceField[];
  choose: FaceField[];
  rejected: { field: FaceField; message: string }[];
  // Sumarse a una campaña o salir, pedido desde el Pipeline, y por qué no se pudo la última vez.
  campaigns: { id: string; ref: string; name: string; text: string; rejection: string | null }[];
  // El SKU de su medida para mandar al canal.
  sku: string | null;
  // Por qué no se puede subir desde la app, si no se puede.
  blocked: string | null;
  // Lo de la ficha (marca, número de pieza, origen) que el canal tiene distinto: va con los datos de catálogo.
  ficha: FichaChange[];
  // El título aprobado en el paso Título que no está en el canal, o que el canal rechazó.
  titleAlert: string | null;
  pipeline: { pipelineStatus: PipelineStatus; pipelineStep: PipelineStep | null; pipelineRemoval: PipelineRemoval | null };
};

/** Las publicaciones con cambios de la app sin subir al canal, o con datos para elegir. */
export async function listToPush(accountId: string, db: PrismaClient = prisma): Promise<ToPushRow[]> {
  const publications = await db.publication.findMany({
    where: { product: { accountId }, channelCopy: { is: { missingSince: null } } },
    select: {
      id: true,
      externalId: true,
      title: true,
      description: true,
      attributes: true,
      media: true,
      price: true,
      installments: true,
      discount: true,
      quantities: true,
      warranty: true,
      skuToPush: true,
      pipelineStatus: true,
      pipelineStep: true,
      pipelineRemoval: true,
      product: { select: { brand: true, partNumber: true, origin: true } },
      store: { select: { name: true, channel: { select: { kind: true, name: true } }, connection: { select: { status: true } } } },
      channelCopy: { select: { fingerprints: true, agreed: true, rejections: true, price: true, installments: true, discount: true, details: true } },
      campaignRequests: { orderBy: { createdAt: 'asc' }, select: { id: true, ref: true, action: true, name: true, kind: true, price: true, rejection: true } },
    },
    orderBy: { updatedAt: 'desc' },
  });
  const notPushed = await titlesNotPushed(db, { accountId });
  const rows: ToPushRow[] = [];
  for (const p of publications) {
    const summary = faceSummary(fingerprintsOf(faceValues(p)), p.channelCopy);
    const channelName = p.store.channel.name;
    const ficha = fichaChanges(p.product, channelFichaOf(p.channelCopy?.details), getChannelAdapter(p.store.channel.kind, channelName).catalog?.productFieldIds);
    // La ficha distinta del canal deja los datos de catálogo por subir.
    if (ficha.length > 0 && !summary.draft.includes('attributes') && !summary.choose.includes('attributes')) summary.draft.push('attributes');
    // Un título aprobado que no está en el canal queda para subir, aunque lo acordado diga otra cosa.
    const titleAlert = notPushed.get(p.id);
    if (titleAlert?.kind === 'sin_subir' && !summary.draft.includes('title') && !summary.choose.includes('title')) summary.draft.unshift('title');
    if (summary.draft.length === 0 && summary.choose.length === 0 && p.campaignRequests.length === 0 && !p.skuToPush && !titleAlert) continue;
    rows.push({
      id: p.id,
      externalId: p.externalId,
      title: p.title,
      storeName: p.store.name,
      channelName,
      draft: summary.draft,
      choose: summary.choose,
      rejected: summary.rejected.map(({ field, message }) => ({ field, message })),
      campaigns: p.campaignRequests.map((c) => ({
        id: c.id,
        ref: c.ref,
        name: c.name,
        text: campaignText({ action: c.action === 'JOIN' ? 'join' : 'leave', name: c.name, kind: c.kind, price: c.price === null ? null : Number(c.price) }),
        rejection: c.rejection,
      })),
      sku: p.skuToPush,
      blocked: !getChannelPublisher(p.store.channel.kind)
        ? `Todavía no se pueden subir cambios a ${channelName}.`
        : p.store.connection?.status !== 'ACTIVE'
          ? `La tienda no está conectada con ${channelName}.`
          : null,
      pipeline: { pipelineStatus: p.pipelineStatus, pipelineStep: p.pipelineStep, pipelineRemoval: p.pipelineRemoval },
      ficha,
      titleAlert: titleAlert ? titleNotPushedText(titleAlert) : null,
    });
  }
  return rows;
}
