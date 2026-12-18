import { adoptChannelCategory } from '@/lib/channel-category';
import { assignSaleOptions } from '@/lib/sale-options';
import { Prisma, type PrismaClient } from '@/generated/prisma/client';
import type { SyncTrigger } from '@/generated/prisma/enums';
import { getChannelAdapter } from '@/channels';
import { ConnectError } from '@/channels/connect';
import { getChannelListings, LISTINGS_BATCH, type ChannelFamily, type ChannelListing, type ChannelListings } from '@/channels/listings';
import type { ChannelAdapter } from '@/channels/types';
import {
  FACE_FIELDS,
  channelFaceValues,
  faceSummary,
  faceValues,
  attributeDiff,
  fingerprintsOf,
  discountText,
  heldDiscount,
  installmentsText,
  familyTitleAgreement,
  fingerprint,
  isOldAttributesPrint,
  oldAgreementSide,
  parseFingerprints,
  parseRejections,
  planFaces,
  upgradeAttributePrints,
  priceText,
  storedPrints,
  type FaceField,
  type FaceValues,
  type Fingerprints,
} from '@/domain/channel-sync';
import { familyDetails, needsFamilyRead, titleWithoutMeasure } from '@/domain/families';
import { channelPhotos, parseVariantListings } from '@/domain/media';
import { channelQuantities } from '@/domain/quantities';
import { parseMetrics, type Metrics } from '@/domain/measurements';
import { parseNameValueList, type NameValue } from '@/domain/name-value';
import { sameTitleBarMeasure } from '@/domain/title-measure';
import { isInternalAttribute } from '@/domain/attribute-values';
import { findField, normalizeText } from '@/domain/catalog-data';
import { singleMeasure } from '@/lib/stock-plan';
import { countReturns, parseRemovedAttributes, withoutRemoved } from '@/domain/removed-attributes';
import { OPEN_STATUSES, TASK_TITLE_MAX } from '@/domain/tasks';
import { stockTaskRecipients } from '@/lib/stock-task-recipients';
import { isUniqueViolation } from '@/domain/publications';
import { listingAttributeIds, listingAttributes } from '@/importers/channel-listings';
import { withAccessToken } from '@/lib/connections';
import { fillFamilyCodes, joinKnownFamilies } from '@/lib/families';
import { familyListing, readVariantListings, variantListingOwners } from '@/lib/variant-listings';
import { choiceExclusion } from '@/domain/sync-choices';
import { choiceExclusionSelect } from '@/lib/sync-choices';

// La lectura automática del canal: recorre las publicaciones de cada tienda
// conectada, guarda la cara del canal y trae a la app lo que cambió allá,
// salvo que choque con un cambio de la app. Corre por tandas y con un tope de
// tiempo por pedido: lo que no llega a leer lo sigue el próximo. Recibe la base
// por parámetro para poder probarlo con una base de prueba y un canal simulado.

type Db = PrismaClient;
type Tx = Prisma.TransactionClient;

// Una pasada programada no arranca si hubo otra hace menos de esto.
const SCHEDULE_GAP_MS = 50 * 60 * 1000;
// Una pasada que no terminó en este tiempo se da por fallida y se empieza otra.
// Con más de mil publicaciones y la tarea programada de GitHub, que a veces
// corre cada varias horas, una pasada puede llevar más de un día: con 6 horas
// se tiraba antes de terminar y volvía a empezar de cero.
const STALE_MS = 3 * 24 * 60 * 60 * 1000;
// La descripción se vuelve a pedir aunque el canal no diga que cambió.
const DESCRIPTION_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const MAX_ERRORS = 50;

export class SyncError extends Error {}

type SyncErrorEntry = { at: string; message: string };

function errorsOf(raw: unknown): SyncErrorEntry[] {
  return Array.isArray(raw) ? (raw as SyncErrorEntry[]) : [];
}

function dayIn(timeZone: string, now: Date): Date {
  return new Date(`${new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' }).format(now)}T00:00:00Z`);
}

const asJson = (v: unknown) => (v === null || v === undefined ? Prisma.JsonNull : (v as Prisma.InputJsonValue));

// ───────────────────────────── Empezar una pasada ─────────────────────────────

/** Las tiendas que se pueden leer: conectadas y de un canal que sabe leer sus publicaciones. */
export async function syncableStores(db: Db, accountId?: string) {
  const stores = await db.store.findMany({
    where: { connection: { status: 'ACTIVE' }, ...(accountId ? { accountId } : {}) },
    select: { id: true, name: true, accountId: true, channel: { select: { kind: true, name: true } } },
    orderBy: { createdAt: 'asc' },
  });
  return stores.filter((s) => getChannelListings(s.channel.kind) !== null);
}

/**
 * La pasada en curso de la tienda, o una nueva. Una programada no empieza si
 * hubo otra hace poco: así dos avisos seguidos no leen dos veces. Devuelve null
 * si no hay nada que hacer.
 */
export async function startSync(
  db: Db,
  args: { storeId: string; trigger: SyncTrigger; userId?: string | null; now?: Date },
): Promise<{ id: string } | null> {
  const now = args.now ?? new Date();
  const running = await db.channelSync.findFirst({ where: { storeId: args.storeId, status: 'RUNNING' }, select: { id: true, startedAt: true } });
  if (running && now.getTime() - running.startedAt.getTime() < STALE_MS) return { id: running.id };
  if (running) {
    await db.channelSync.update({
      where: { id: running.id },
      data: { status: 'FAILED', finishedAt: now, leaseUntil: null, errors: [{ at: now.toISOString(), message: 'No terminó en 3 días: se empezó otra.' }] },
    });
  }
  if (args.trigger === 'SCHEDULE') {
    const last = await db.channelSync.findFirst({ where: { storeId: args.storeId }, orderBy: { startedAt: 'desc' }, select: { startedAt: true } });
    if (last && now.getTime() - last.startedAt.getTime() < SCHEDULE_GAP_MS) return null;
  }
  // Las eliminadas quedan archivadas en la app: ya no se leen.
  const publications = await db.publication.findMany({
    where: { storeId: args.storeId, externalId: { not: null }, channelStatus: { not: 'DELETED' } },
    select: { externalId: true, pipelineStatus: true, channelCopy: { select: { readAt: true } } },
    orderBy: { externalId: 'asc' },
  });
  const ids = readOrder(publications);
  try {
    return await db.channelSync.create({
      data: { storeId: args.storeId, trigger: args.trigger, userId: args.userId ?? null, startedAt: now, ids, total: ids.length },
      select: { id: true },
    });
  } catch (e) {
    // Otro pedido la empezó al mismo tiempo: se sigue esa.
    if (!isUniqueViolation(e)) throw e;
    return db.channelSync.findFirst({ where: { storeId: args.storeId, status: 'RUNNING' }, select: { id: true } });
  }
}

/**
 * En qué orden se leen: primero las que nunca se leyeron, después las del
 * pipeline, después las demás de la que hace más que no se lee. Así una
 * publicación nueva no espera a que la pasada recorra todas las otras.
 */
export function readOrder(publications: { externalId: string | null; pipelineStatus: string; channelCopy: { readAt: Date } | null }[]): string[] {
  const rank = (p: (typeof publications)[number]) => (!p.channelCopy ? 0 : p.pipelineStatus === 'IN_PIPELINE' ? 1 : 2);
  return publications
    .filter((p) => p.externalId)
    .sort((a, b) => rank(a) - rank(b) || (a.channelCopy?.readAt.getTime() ?? 0) - (b.channelCopy?.readAt.getTime() ?? 0) || a.externalId!.localeCompare(b.externalId!))
    .map((p) => p.externalId!);
}

/** Si lo único distinto entre los datos de catálogo de la app y los del canal son los que la app sacó. */
function onlyRemoved(app: NameValue[], channel: NameValue[]): boolean {
  const d = attributeDiff(app, channel);
  return d.changed.length === 0 && d.added.length === 0 && d.removed.length > 0;
}

// ───────────────────────────── Una publicación ─────────────────────────────

/** Si lo acordado del título ya se comparó con el nombre de la familia del canal. */
function comparesFamilyName(details: unknown): boolean {
  return !!details && typeof details === 'object' && !Array.isArray(details) && (details as Record<string, unknown>).titleBasis === 'family';
}

type CopyRow = {
  channelUpdatedAt: Date | null;
  descriptionReadAt: Date | null;
  description: string | null;
  agreed: unknown;
};

function needsDescription(copy: CopyRow | null | undefined, listing: ChannelListing, now: Date): boolean {
  if (!copy?.descriptionReadAt) return true;
  if (now.getTime() - copy.descriptionReadAt.getTime() > DESCRIPTION_MAX_AGE_MS) return true;
  const changedAt = listing.updatedAt ? new Date(listing.updatedAt) : null;
  if (!changedAt || Number.isNaN(changedAt.getTime()) || !copy.channelUpdatedAt) return true;
  return changedAt.getTime() > copy.channelUpdatedAt.getTime();
}

function writeFace(field: FaceField, value: FaceValues[FaceField]): Prisma.PublicationUpdateInput {
  // Las fotos que se toman del canal: la publicación vuelve a seguir a las del canal.
  if (field === 'photos') return { media: Prisma.DbNull };
  // Las cantidades también: vuelven a seguir a las del canal.
  if (field === 'quantity') return { quantities: Prisma.DbNull };
  // La garantía también: vuelve a seguir a la del canal.
  if (field === 'warranty') return { warranty: Prisma.DbNull };
  if (field === 'attributes') return { attributes: value as NameValue[] };
  if (field === 'installments') return { installments: value === null ? null : Number(value) };
  return { [field]: (value as string | null) ?? null };
}

/** Lo que mide el canal, para la medición del día. */
function listingMetrics(listing: ChannelListing): Metrics {
  const metrics: Metrics = {
    photo_count: listing.photos.length,
    has_video: listing.hasVideo,
    attribute_count: listing.attributeCount,
  };
  if (listing.sold !== null) metrics.sold_visible = listing.sold;
  if (listing.visits90d !== null) metrics.visits_90d = listing.visits90d;
  if (listing.quality !== null) metrics.channel_quality = listing.quality;
  return metrics;
}

/**
 * Un dato de catálogo borrado a propósito que el canal volvió a poner: queda en el Registro. Si ya es la segunda
 * vez, el canal no lo deja borrado desde la app: una tarea para borrarlo a mano allá.
 */
async function noteReturnedAttributes(
  tx: Tx,
  args: { accountId: string; publicationId: string; externalId: string | null; title: string | null; channelName: string; returned: { name: string; value: string; times: number }[]; now: Date },
): Promise<void> {
  const list = args.returned.map((r) => `«${r.name}: ${r.value}»`).join(', ');
  await tx.channelSyncChange.create({
    data: { publicationId: args.publicationId, field: 'attributes', kind: 'REJECTED', before: asJson([]), after: asJson(args.returned.map((r) => ({ name: r.name, value: r.value }))), message: `Volvió en ${args.channelName} ${list}, que se había borrado a propósito. La app no lo copió: queda por subir para borrarlo otra vez.` },
  });
  const stubborn = args.returned.filter((r) => r.times >= 2);
  if (stubborn.length === 0) return;
  const autoKey = `borrar-dato:${args.publicationId}`;
  const open = await tx.task.findFirst({ where: { accountId: args.accountId, autoKey, status: { in: [...OPEN_STATUSES] } }, select: { id: true } });
  if (open) return;
  const recipients = await stockTaskRecipients(tx, args.accountId);
  if (recipients.length === 0) return;
  await tx.task.create({
    data: {
      accountId: args.accountId,
      title: `Borrar a mano en ${args.channelName}: ${stubborn.map((r) => r.name).join(', ')}`.slice(0, TASK_TITLE_MAX),
      description: `En la publicación ${args.externalId ?? ''} (${args.title ?? 'sin título'}), ${args.channelName} volvió a poner ${stubborn.map((r) => `«${r.name}: ${r.value}»`).join(', ')} después de que la app lo borró ${stubborn[0].times} veces. Desde la app no queda borrado: hay que borrarlo a mano en ${args.channelName}, en Modificar, Características secundarias.`,
      autoKey,
      assignees: { create: recipients.map((userId) => ({ userId })) },
      publications: { create: [{ publicationId: args.publicationId }] },
    },
  });
}

/** Guarda la cara del canal de una publicación y trae a la app lo que cambió solo allá. Devuelve los datos que tomó. */
async function applyListing(
  tx: Tx,
  ctx: { syncId: string | null; adapter: ChannelAdapter; day: Date; now: Date },
  publicationId: string,
  listing: ChannelListing,
  descriptionRead: boolean,
  // La familia, si se leyó esta vez. Sin leer, queda la que ya estaba.
  family?: ChannelFamily | null,
): Promise<FaceField[]> {
  const p = await tx.publication.findUniqueOrThrow({
    where: { id: publicationId },
    select: {
      familyId: true,
      variantKey: true,
      title: true,
      description: true,
      attributes: true,
      removedAttributes: true,
      externalId: true,
      product: { select: { accountId: true, variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } },
      media: true,
      price: true,
      installments: true,
      discount: true,
      quantities: true,
      warranty: true,
      importRun: { select: { origin: true } },
      channelCopy: {
        select: {
          description: true,
          descriptionReadAt: true,
          agreed: true,
          fingerprints: true,
          price: true,
          installments: true,
          discount: true,
          discountUntil: true,
          discountSentAt: true,
          details: true,
          categoryId: true,
          attributes: true,
        },
      },
    },
  });
  const app = faceValues(p);
  const channel: FaceValues = {
    // Si el canal la agrupa en una familia, el título que se edita es el nombre de la familia: cada medida lo muestra
    // con su medida al final. Pasa aunque en la app la publicación esté sola.
    title: listing.channelFamilyName || (p.familyId && listing.title ? titleWithoutMeasure(listing.title, p.variantKey) : listing.title),
    description: descriptionRead ? listing.description : (p.channelCopy?.description ?? null),
    attributes: listingAttributes(listing, ctx.adapter),
    photos: channelPhotos(listing.photos, listing.photoIds, listing.variations),
    price: priceText(listing.price),
    installments: installmentsText(listing.installments),
    discount: discountText(listing.discount),
    quantity: channelQuantities(listing.quantity, listing.variations),
    warranty: listing.warranty ?? null,
  };
  // Los datos de catálogo que la app tiene, el canal no devuelve y la categoría no tiene en su formulario: no se
  // pueden subir nunca (el canal los rechaza) y dejaban una diferencia que no se cierra. Se sacan de la app y queda
  // anotado en el Registro con lo que eran. Solo si la app conoce el formulario de la categoría.
  const form = listing.categoryId ? (ctx.adapter.catalog?.category(listing.categoryId)?.fields ?? []) : [];
  const knownIds = listingAttributeIds(listing, ctx.adapter);
  const inChannel = new Set(channel.attributes.map((a) => normalizeText(a.name)));
  const orphans = form.length > 0 ? app.attributes.filter((a) => a.value.trim() !== '' && !isInternalAttribute(a.name) && !inChannel.has(normalizeText(a.name)) && !findField(form, a.name) && !knownIds[normalizeText(a.name)]) : [];
  if (orphans.length > 0) {
    const gone = new Set(orphans.map((a) => normalizeText(a.name)));
    app.attributes = app.attributes.filter((a) => !gone.has(normalizeText(a.name)));
  }
  // Al revés: lo que el canal tiene, la app no, y no es un campo del formulario de la categoría, lo pone el canal por
  // su cuenta (por ejemplo "Tiene compatibilidades"). No se puede cambiar desde la app, así que no es una diferencia
  // ni algo para elegir. Cuando es lo único distinto, la app lo toma y la publicación deja de figurar con cambios.
  // Salvo lo que se borró a propósito, que se sigue avisando. Si la app sigue con lo último acordado, lo trae la
  // lectura como cualquier cambio del canal.
  const removedOnPurpose = new Set(parseRemovedAttributes(p.removedAttributes).map((r) => normalizeText(r.name)));
  const gap = attributeDiff(app.attributes, channel.attributes);
  const onlyTheirs =
    form.length > 0 &&
    app.attributes.length > 0 &&
    gap.changed.length === 0 &&
    gap.added.length === 0 &&
    gap.removed.length > 0 &&
    gap.removed.every((a) => !findField(form, a.name) && !removedOnPurpose.has(normalizeText(a.name)));
  const agreedBefore = p.channelCopy ? storedPrints(p.channelCopy).agreed.attributes : undefined;
  const adopted = onlyTheirs && !(agreedBefore !== undefined && agreedBefore === fingerprint('attributes', app.attributes)) ? gap.removed : [];
  if (adopted.length > 0) app.attributes = [...app.attributes, ...adopted.map((a) => ({ name: a.name, value: a.value }))];
  // El título de la app y el del canal que solo se diferencian en la medida que vende la publicación no son una
  // diferencia: el canal muestra el nombre de la familia, sin la medida. No se toca ningún lado: para comparar vale
  // el de la app, y el del canal queda guardado aparte para avisarlo.
  // La medida sale de la publicación: la que tiene elegida, la del SKU que leyó el canal, o la única del producto.
  const sold =
    singleMeasure(p.product, { details: { skus: listing.skus } }, p.variantKey)?.measure ??
    (p.product.variants.length === 1 ? p.product.variants[0].measure : null) ??
    p.variantKey?.match(/(?:^| )medida:(\S+)/)?.[1] ??
    null;
  let titleInChannel: string | null = null;
  if (app.title && channel.title && app.title.trim() !== channel.title.trim() && sameTitleBarMeasure(app.title, channel.title, sold)) {
    titleInChannel = channel.title;
    channel.title = app.title;
  }
  const appPrints = fingerprintsOf(app);
  const channelPrints = fingerprintsOf(channel);
  // Un canal que no informa la garantía: del lado del canal queda vacía, para que la de la app se pueda subir.
  if (channel.warranty === null) channelPrints.warranty = '';
  // La primera vez, el precio del canal gana: el que tenía la app venía de una planilla.
  const lastAgreed: Fingerprints = p.channelCopy ? storedPrints(p.channelCopy).agreed : { price: appPrints.price };
  // Las cuotas, el descuento y la garantía que se decidieron en la app antes de conocer los del canal quedan para subir.
  for (const field of ['installments', 'discount', 'warranty'] as const) {
    if (!lastAgreed[field] && app[field] !== null) lastAgreed[field] = channelPrints[field];
  }
  // Antes los títulos solo se diferenciaban en la medida y ya no (cambió el de la app): si el canal sigue con el
  // mismo título, el cambio es solo de la app y queda para subir, no para elegir.
  const wasInChannel = p.channelCopy?.details && typeof p.channelCopy.details === 'object' && !Array.isArray(p.channelCopy.details) ? (p.channelCopy.details as Record<string, unknown>).titleInChannel : null;
  if (titleInChannel === null && typeof wasInChannel === 'string' && channel.title !== null && channel.title.trim() === wasInChannel.trim()) lastAgreed.title = channelPrints.title;
  // Lo acordado de los datos de catálogo guardado con la comparación vieja pasa a la nueva, sin perder en qué estaba.
  if (p.channelCopy && isOldAttributesPrint(lastAgreed.attributes)) {
    const moved = upgradeAttributePrints({ app: app.attributes, channel: parseNameValueList(p.channelCopy.attributes), prints: {}, agreed: lastAgreed });
    if (moved) lastAgreed.attributes = moved.agreed;
  }
  // Lo que quedó para elegir solo porque un lado tenía datos internos del canal que el otro no: lo acordado era de
  // un lado, así que el cambio es del otro. Queda para subir o para traer, no para elegir.
  if (lastAgreed.attributes && appPrints.attributes !== channelPrints.attributes && lastAgreed.attributes !== appPrints.attributes && lastAgreed.attributes !== channelPrints.attributes) {
    const side = oldAgreementSide(lastAgreed.attributes, app.attributes, channel.attributes) ?? (p.channelCopy ? oldAgreementSide(lastAgreed.attributes, app.attributes, parseNameValueList(p.channelCopy.attributes)) : undefined);
    if (side !== undefined) lastAgreed.attributes = side === fingerprint('attributes', app.attributes) ? appPrints.attributes : channelPrints.attributes;
  }
  // Traída del canal: lo de la app salió del canal, así que lo que cambió antes
  // de la primera lectura es un cambio de la app, para subir, y no algo para elegir.
  if (p.importRun?.origin === 'CHANNEL_API') {
    for (const field of FACE_FIELDS) {
      if (lastAgreed[field] === undefined && appPrints[field]) lastAgreed[field] = channelPrints[field];
    }
  }
  // La primera lectura que compara el título con el nombre de la familia del canal: lo que quedó
  // de la comparación vieja, con el título que muestra el canal con la medida, se resuelve.
  if (listing.channelFamilyName && p.channelCopy && !comparesFamilyName(p.channelCopy.details)) {
    const approval = await tx.titleApproval.findFirst({
      where: {
        title: { not: null },
        outcome: { in: ['KEPT', 'WRITTEN'] },
        OR: [{ publicationId }, ...(p.familyId ? [{ publication: { familyId: p.familyId } }] : [])],
      },
      orderBy: { createdAt: 'desc' },
      select: { title: true },
    });
    lastAgreed.title = familyTitleAgreement({
      app: appPrints.title,
      channel: channelPrints.title,
      agreed: lastAgreed.title,
      approved: approval?.title ? fingerprint('title', approval.title) : null,
      shown: listing.title ? fingerprint('title', listing.title) : null,
    });
  }
  // Los datos de catálogo que la app sacó y el canal todavía tiene, mientras no se borran allá: si cambió algo
  // más en el canal (por ejemplo, porque se subió otro dato desde otra opción de la medida), no es para elegir.
  // Lo único distinto es lo que la app quiere borrar: queda como borrador, para subir.
  if (
    lastAgreed.attributes !== undefined &&
    appPrints.attributes !== lastAgreed.attributes &&
    channelPrints.attributes !== lastAgreed.attributes &&
    appPrints.attributes !== channelPrints.attributes &&
    onlyRemoved(app.attributes, channel.attributes)
  ) {
    lastAgreed.attributes = channelPrints.attributes;
  }
  // Para elegir es solo cuando cambió en los dos lados. Si lo acordado ya no se reconoce, se mira qué pasó de verdad:
  // el último valor que quedó igual en los dos lados (lo último que se subió, se trajo o se eligió, del Registro). Si
  // el canal sigue con ese, el cambio es solo de la app y queda por subir.
  // Y si la app solo sumó datos que el canal no tiene, sin ninguno con otro valor ni ninguno de menos, tampoco hay
  // nada que elegir: queda por subir.
  // También cuando no hay nada acordado guardado: pasa en las que creó la app.
  if (appPrints.attributes !== lastAgreed.attributes && channelPrints.attributes !== lastAgreed.attributes && appPrints.attributes !== channelPrints.attributes && appPrints.attributes !== '' && channelPrints.attributes !== '') {
    const last = await tx.channelSyncChange.findFirst({
      // Sin contar las líneas que anotan lo que se sacó de la app por no ser de la categoría: no son un acuerdo.
      where: { publicationId, field: 'attributes', kind: { in: ['SENT', 'TAKEN', 'CHOSE_APP', 'CHOSE_CHANNEL', 'DISCARDED'] }, OR: [{ message: null }, { NOT: { message: { startsWith: 'Se sacaron de la app' } } }] },
      orderBy: { createdAt: 'desc' },
      select: { after: true },
    });
    const settled = last ? fingerprint('attributes', parseNameValueList(last.after)) : null;
    const d = attributeDiff(app.attributes, channel.attributes);
    // Nunca al revés: aunque la app siga con lo último acordado, lo que cambió en el canal no se trae solo en este
    // caso dudoso. Queda para elegir, así no se pisa lo que la app tiene cargado.
    if (settled !== null && settled === channelPrints.attributes) lastAgreed.attributes = channelPrints.attributes;
    else if (d.changed.length === 0 && d.removed.length === 0 && d.added.length > 0) lastAgreed.attributes = channelPrints.attributes;
  }
  const plans = planFaces(appPrints, channelPrints, lastAgreed);
  const hold = heldDiscount(app.discount, channel.discount, p.channelCopy, ctx.now);

  const agreed: Fingerprints = {};
  let update: Prisma.PublicationUpdateInput = {};
  const taken: FaceField[] = [];
  // Los datos de catálogo borrados a propósito que el canal volvió a poner desde la lectura anterior.
  const removedBefore = parseRemovedAttributes(p.removedAttributes);
  const returns = countReturns(removedBefore, parseNameValueList(p.channelCopy?.attributes), channel.attributes, ctx.now);
  const removed = returns.list;
  if (adopted.length > 0) update = { ...update, attributes: app.attributes };
  if (orphans.length > 0) {
    update = { ...update, attributes: app.attributes };
    await tx.channelSyncChange.create({
      data: { syncId: ctx.syncId, publicationId, field: 'attributes', kind: 'DISCARDED', before: asJson(orphans), after: asJson(app.attributes), message: `Se sacaron de la app ${orphans.map((a) => `«${a.name}: ${a.value}»`).join(', ')}: no son campos de la categoría en ${ctx.adapter.name} y el canal no los tiene, así que no se pueden subir.` },
    });
  }
  if (returns.newly.length > 0) {
    update = { ...update, removedAttributes: removed };
    await noteReturnedAttributes(tx, { accountId: p.product.accountId, publicationId, externalId: p.externalId, title: p.title, channelName: ctx.adapter.name, returned: returns.newly, now: ctx.now });
  }
  for (const plan of plans) {
    if (plan.field === 'discount' && hold) {
      // Todavía no se ve: queda como estaba. Venció: queda para volver a subir, como un cambio de la app.
      const keep = hold === 'expired' ? channelPrints.discount : lastAgreed.discount;
      if (keep !== undefined) agreed.discount = keep;
      continue;
    }
    if (plan.agreed !== undefined) agreed[plan.field] = plan.agreed;
    if (!plan.take) continue;
    // Los datos de catálogo que se borraron a propósito y el canal volvió a poner no se copian: lo demás sí. Quedan
    // distintos del canal, por subir, para borrarlos otra vez.
    const incoming = plan.field === 'attributes' && removed.length > 0 ? withoutRemoved(channel.attributes, removed) : channel[plan.field];
    update = { ...update, ...writeFace(plan.field, incoming) };
    taken.push(plan.field);
    await tx.channelSyncChange.create({
      data: {
        syncId: ctx.syncId,
        publicationId,
        field: plan.field,
        kind: 'TAKEN',
        before: asJson(app[plan.field]),
        after: asJson(channel[plan.field]),
      },
    });
  }

  // El estado y el link los maneja el canal: la app los toma siempre.
  await tx.publication.update({
    where: { id: publicationId },
    data: {
      ...update,
      channelStatus: listing.status,
      ...(listing.url ? { url: listing.url } : {}),
    },
  });

  const copy = {
    readAt: ctx.now,
    channelUpdatedAt: listing.updatedAt && !Number.isNaN(Date.parse(listing.updatedAt)) ? new Date(listing.updatedAt) : null,
    descriptionReadAt: descriptionRead ? ctx.now : (p.channelCopy?.descriptionReadAt ?? null),
    missingSince: null,
    title: channel.title,
    description: channel.description,
    attributes: channel.attributes,
    price: listing.price,
    installments: listing.installments,
    discount: listing.discount,
    quantity: listing.quantity,
    stockInChannel: listing.stockInChannel,
    ...(listing.flex !== undefined ? { flex: listing.flex } : {}),
    warranty: asJson(listing.warranty ?? null),
    // Un descuento que llegó del canal no es de la app: no se renueva.
    ...(taken.includes('discount') ? { discountUntil: null, discountSentAt: null } : {}),
    status: listing.status,
    statusReason: listing.statusReason ?? null,
    statusNeedsFix: listing.statusNeedsFix ?? false,
    statusBlocked: listing.statusBlocked ?? false,
    closedByChannel: listing.closedByChannel ?? false,
    // Sin consultar, queda el que había; si la consulta no trajo ninguno y sigue frenada, también.
    ...(listing.moderationReason !== undefined && (listing.moderationReason !== null || !(listing.statusBlocked || listing.closedByChannel || listing.statusNeedsFix || listing.status === 'UNDER_REVIEW')) ? { moderationReason: listing.moderationReason } : {}),
    channelProductId: listing.channelProductId ?? null,
    url: listing.url,
    photos: listing.photos,
    photoIds: listing.photoIds ?? [],
    variations: listing.variations,
    hasVideo: listing.hasVideo,
    details: {
      brand: listing.brand,
      partNumber: listing.partNumber,
      origin: listing.origin,
      skus: listing.skus,
      measures: listing.measures,
      categoryName: listing.categoryName,
      channelProductId: listing.channelProductId ?? null,
      channelFamilyName: listing.channelFamilyName ?? null,
      factoryPackage: listing.factoryPackage ?? null,
      // El título ya se compara con el nombre de la familia: lo acordado es sobre ese.
      titleBasis: listing.channelFamilyName ? 'family' : null,
      // El título que tiene el canal cuando solo le falta, o le sobra, la medida respecto del de la app.
      titleInChannel,
      ...familyDetails(family, p.channelCopy?.details, ctx.now),
    },
    categoryId: listing.categoryId,
    attributeIds: listingAttributeIds(listing, ctx.adapter),
    fingerprints: channelPrints,
    agreed,
  };
  await tx.channelCopy.upsert({ where: { publicationId }, create: { publicationId, ...copy }, update: copy });
  // Si el canal le cambió la categoría, la app la toma en toda la familia y sus opciones de venta.
  await adoptChannelCategory(tx, {
    publicationId,
    before: p.channelCopy?.categoryId ?? null,
    after: listing.categoryId ?? null,
    adapter: ctx.adapter,
    details: copy.details,
    syncId: ctx.syncId,
  });

  // La medición del día: se suma a la que ya había, que puede traer datos de una planilla.
  const where = { publicationId_takenAt: { publicationId, takenAt: ctx.day } };
  const before = await tx.measurement.findUnique({ where, select: { metrics: true } });
  const metrics = { ...parseMetrics(before?.metrics), ...listingMetrics(listing) };
  await tx.measurement.upsert({
    where,
    create: { publicationId, takenAt: ctx.day, source: 'IMPORT', metrics },
    update: { metrics },
  });
  return taken;
}

/**
 * Las familias de las publicaciones leídas que hace mucho no se leen, si el
 * canal agrupa las medidas. Una falla no corta la lectura: se prueba en la
 * próxima pasada. Solo una llave vencida corta.
 */
async function readFamiliesFor(
  listings: ChannelListings,
  token: string,
  userId: string,
  read: ChannelListing[],
  details: (externalId: string) => unknown,
  now: Date,
): Promise<Map<string, ChannelFamily | null>> {
  if (!listings.readFamilies) return new Map();
  const wanted = read.filter((l) => needsFamilyRead(details(l.externalId), l.channelProductId, now)).map((l) => l.channelProductId!);
  if (wanted.length === 0) return new Map();
  try {
    return await listings.readFamilies(token, userId, wanted);
  } catch (e) {
    if (e instanceof ConnectError && e.reauth) throw e;
    if (!(e instanceof ConnectError)) console.error('Error al leer las familias del canal', e instanceof Error ? e.message : e);
    return new Map();
  }
}

/** La familia leída para una publicación: undefined si esta vez no se leyó. */
const familyFor = (families: Map<string, ChannelFamily | null>, listing: ChannelListing) =>
  listing.channelProductId && families.has(listing.channelProductId) ? families.get(listing.channelProductId)! : undefined;

// ───────────────────────────── Seguir una pasada ─────────────────────────────

export type SyncProgress = { id: string; status: 'RUNNING' | 'DONE' | 'FAILED'; position: number; total: number; busy?: boolean };

/**
 * Lee tandas de la pasada hasta que se acabe el tiempo. Si otro pedido la está
 * corriendo, no hace nada. Al terminar cuenta las que quedan para elegir y las
 * que están en el canal y no en la app.
 */
export async function runSyncStep(
  db: Db,
  syncId: string,
  opts: { budgetMs: number; now?: () => Date },
): Promise<SyncProgress> {
  const clock = opts.now ?? (() => new Date());
  const started = clock();
  const claimed = await db.channelSync.updateMany({
    where: { id: syncId, status: 'RUNNING', OR: [{ leaseUntil: null }, { leaseUntil: { lt: started } }] },
    data: { leaseUntil: new Date(started.getTime() + opts.budgetMs + 60_000) },
  });
  const run = await db.channelSync.findUniqueOrThrow({
    where: { id: syncId },
    include: { store: { select: { id: true, accountId: true, channel: { select: { kind: true, name: true } }, account: { select: { timezone: true } } } } },
  });
  const progress = (status: SyncProgress['status'], position: number, busy?: boolean): SyncProgress => ({
    id: run.id,
    status,
    position,
    total: run.total,
    ...(busy ? { busy } : {}),
  });
  if (claimed.count === 0) return progress(run.status, run.position, run.status === 'RUNNING');

  const listings = getChannelListings(run.store.channel.kind);
  const adapter = getChannelAdapter(run.store.channel.kind, run.store.channel.name);
  const ids = Array.isArray(run.ids) ? (run.ids as string[]) : [];
  let position = run.position;
  let errors = errorsOf(run.errors);
  const addError = (message: string) => {
    errors = [...errors, { at: clock().toISOString(), message }].slice(-MAX_ERRORS);
  };

  const fail = async (message: string) => {
    addError(message);
    await db.channelSync.update({ where: { id: run.id }, data: { status: 'FAILED', finishedAt: clock(), leaseUntil: null, position, errors } });
    return progress('FAILED', position);
  };
  if (!listings) return fail(`Todavía no se pueden leer las publicaciones de ${adapter.name}.`);

  try {
    while (position < ids.length && clock().getTime() - started.getTime() < opts.budgetMs) {
      const batch = ids.slice(position, position + LISTINGS_BATCH);
      const now = clock();
      const publications = await db.publication.findMany({
        where: { storeId: run.store.id, externalId: { in: batch } },
        select: {
          id: true,
          externalId: true,
          variantListings: true,
          channelCopy: { select: { channelUpdatedAt: true, descriptionReadAt: true, description: true, agreed: true, details: true } },
        },
      });
      const byId = new Map(publications.map((p) => [p.externalId!, p]));
      // Las medidas que el canal guarda aparte se leen con la primera.
      const families = new Map(
        publications.flatMap((p) => {
          const family = parseVariantListings(p.variantListings);
          return family.length >= 2 ? [[p.externalId!, family] as const] : [];
        }),
      );
      const others = [...families.values()].flatMap((f) => f.map((v) => v.externalId)).filter((id) => !batch.includes(id));
      const withDescription = new Set<string>();
      const result = await withAccessToken(db, run.store.id, async (token, userId) => {
        const read = await listings.readListings(token, userId, batch, {
          description: (l) => {
            const need = needsDescription(byId.get(l.externalId)?.channelCopy, l, now);
            if (need) withDescription.add(l.externalId);
            return need;
          },
        });
        // Las medidas aparte y las familias no dependen una de otra: van a la vez.
        const [members, families] = await Promise.all([
          readVariantListings(listings, token, userId, others),
          readFamiliesFor(listings, token, userId, read.listings, (id) => byId.get(id)?.channelCopy?.details, now),
        ]);
        return { ...read, members, families };
      });

      const ctx = { syncId: run.id, adapter, day: dayIn(run.store.account.timezone, now), now };
      let read = 0;
      let updated = 0;
      // Una medida aparte puede haber venido en la misma tanda que la primera.
      const members = new Map([...result.members, ...result.listings.map((l) => [l.externalId, l] as const)]);
      for (const found of result.listings) {
        const publication = byId.get(found.externalId);
        // Se borró de la app mientras se leía.
        if (!publication) continue;
        const family = families.get(found.externalId);
        const listing = family ? familyListing(found, family, members) : found;
        try {
          const channelFamily = familyFor(result.families, found);
          const taken = await db.$transaction((tx) =>
            applyListing(tx, ctx, publication.id, listing, withDescription.has(listing.externalId), channelFamily),
          );
          read++;
          if (taken.length > 0) updated++;
        } catch (e) {
          console.error('Error al guardar lo leído del canal', listing.externalId, e instanceof Error ? e.message : e);
          addError(`${listing.externalId}: no se pudo guardar lo leído.`);
        }
      }
      const missing = result.missing.filter((id) => byId.has(id));
      if (missing.length > 0) {
        await db.channelCopy.updateMany({
          where: { publicationId: { in: missing.map((id) => byId.get(id)!.id) }, missingSince: null },
          data: { missingSince: now },
        });
        for (const id of missing) addError(`${id}: el canal no la devolvió. Puede estar borrada o ser de otra cuenta.`);
      }
      // Las que llegaron después a una familia que ya está en la app se suman solas,
      // y las familias que creó la app toman el código que les dio el canal.
      try {
        await joinKnownFamilies(db, run.store.id, publications.map((p) => p.id));
        await fillFamilyCodes(db, publications.map((p) => p.id));
      } catch (e) {
        console.error('Error al sumar medidas a su familia', e instanceof Error ? e.message : e);
      }
      position += batch.length;
      await db.channelSync.update({
        where: { id: run.id },
        data: { position, read: { increment: read }, updated: { increment: updated }, missing: { increment: missing.length }, errors },
      });
    }
  } catch (e) {
    if (e instanceof ConnectError && e.reauth) return fail('Hay que volver a conectar la tienda: el canal no aceptó la llave.');
    const connection = await db.channelConnection.findUnique({ where: { storeId: run.store.id }, select: { status: true } });
    if (connection?.status !== 'ACTIVE') return fail('La tienda se desconectó: la pasada quedó a medias.');
    // Demasiados pedidos o una falla pasajera: se sigue en el próximo pedido.
    if (e instanceof ConnectError) addError(e.message);
    else {
      console.error('Error al leer del canal', e instanceof Error ? e.message : e);
      addError('No se pudo leer del canal. Se vuelve a probar en la próxima pasada.');
    }
    await db.channelSync.update({ where: { id: run.id }, data: { leaseUntil: null, position, errors } });
    return progress('RUNNING', position, e instanceof ConnectError && e.busy);
  }

  if (position < ids.length) {
    await db.channelSync.update({ where: { id: run.id }, data: { leaseUntil: null } });
    return progress('RUNNING', position);
  }

  // Con todo leído: las opciones de venta de cada medida.
  await assignSaleOptions(db, run.store.id).catch((e) => console.error('Error al agrupar las opciones de venta', e instanceof Error ? e.message : e));
  const [toChoose, newInChannel] = await Promise.all([
    countToChoose(db, { storeId: run.store.id }),
    countNewInChannel(db, run.store.id, listings).catch(() => null),
  ]);
  await db.channelSync.update({
    where: { id: run.id },
    data: { status: 'DONE', finishedAt: clock(), leaseUntil: null, toChoose, newInChannel },
  });
  await db.store.update({ where: { id: run.store.id }, data: { syncToChoose: toChoose } });
  badgeCache.delete(run.store.accountId);
  return progress('DONE', position);
}

/**
 * Cuántas publicaciones tienen datos para elegir, contadas en el momento. Con
 * la misma regla que la pantalla y list_sync_choices: las que siguen en el
 * canal, sin las del pipeline, sus opciones de venta y su familia, ni las
 * finalizadas.
 */
async function countToChoose(db: Db, where: Prisma.PublicationWhereInput): Promise<number> {
  const publications = await db.publication.findMany({
    where: { ...where, channelCopy: { is: { missingSince: null } } },
    select: { ...choiceExclusionSelect, title: true, description: true, attributes: true, media: true, price: true, installments: true, discount: true, quantities: true, warranty: true, channelCopy: { select: { fingerprints: true, agreed: true, price: true, installments: true, discount: true } } },
  });
  return publications.filter((p) => !choiceExclusion(p) && faceSummary(fingerprintsOf(faceValues(p)), p.channelCopy).choose.length > 0).length;
}

// El globo se pide en cada pantalla: el número se guarda unos segundos para no
// contar todo de nuevo en cada clic. Elegir lo borra en el momento.
const BADGE_TTL_MS = 30_000;
const badgeCache = new Map<string, { n: number; at: number }>();

/** Vuelve a contar el globo de Sincronización de esas tiendas, por ejemplo después de elegir. */
export async function refreshSyncBadge(db: Db, storeIds: string[]): Promise<void> {
  const stores = await db.store.findMany({ where: { id: { in: [...new Set(storeIds)] } }, select: { id: true, accountId: true } });
  for (const s of stores) {
    badgeCache.delete(s.accountId);
    const n = await countToChoose(db, { storeId: s.id });
    await db.store.update({ where: { id: s.id }, data: { syncToChoose: n } });
  }
}

/**
 * El número del globo de Sincronización de la cuenta, contado en el momento
 * con la misma regla que la pantalla. No depende de que termine una lectura.
 */
export async function syncBadgeCount(db: Db, accountId: string, now = Date.now()): Promise<number> {
  const hit = badgeCache.get(accountId);
  if (hit && now - hit.at < BADGE_TTL_MS) return hit.n;
  const n = await countToChoose(db, { product: { accountId } });
  badgeCache.set(accountId, { n, at: now });
  return n;
}

/** Para las pruebas: olvida los números guardados del globo. */
export function forgetSyncBadges(): void {
  badgeCache.clear();
}

/** Las activas y pausadas del canal que la app no tiene. */
async function countNewInChannel(db: Db, storeId: string, listings: NonNullable<ReturnType<typeof getChannelListings>>): Promise<number> {
  const listed = await withAccessToken(db, storeId, (token, userId) => listings.listIds(token, userId, ['active', 'paused']));
  // Las medidas que el canal guarda aparte ya están en la app, en su familia.
  const owners = await variantListingOwners(db, storeId);
  const ids = listed.filter((id) => !owners.has(id));
  const known = await db.publication.findMany({ where: { storeId, externalId: { in: ids } }, select: { externalId: true } });
  return ids.length - known.length;
}

/**
 * Lo que corre la tarea programada: sigue o empieza la pasada de cada tienda
 * conectada, hasta que se acabe el tiempo. pending dice si quedó algo por leer.
 */
/**
 * Pasa a la comparación nueva las huellas de los datos de catálogo guardadas con la vieja, sin leer el canal: con lo
 * que la app ya tiene guardado de cada lado. De a tandas grandes, para terminar en una sola pasada. publicationIds:
 * solo esas. Devuelve cuántas pasó y si quedan.
 */
export async function upgradeCatalogPrints(db: Db, opts: { budgetMs?: number; publicationIds?: string[] } = {}): Promise<{ upgraded: number; pending: boolean }> {
  const started = Date.now();
  const CHUNK = 400;
  let upgraded = 0;
  for (;;) {
    // Vieja: una huella de datos de catálogo que no está vacía y no lleva la marca de la comparación nueva.
    const rows = opts.publicationIds
      ? await db.$queryRaw<{ publicationId: string }[]>`
          SELECT "publicationId" FROM channel_copies
          WHERE "publicationId" = ANY(${opts.publicationIds})
            AND ((COALESCE(fingerprints->>'attributes', '') <> '' AND fingerprints->>'attributes' NOT LIKE 'a2:%')
              OR (COALESCE(agreed->>'attributes', '') <> '' AND agreed->>'attributes' NOT LIKE 'a2:%'))
          LIMIT ${CHUNK}`
      : await db.$queryRaw<{ publicationId: string }[]>`
          SELECT "publicationId" FROM channel_copies
          WHERE (COALESCE(fingerprints->>'attributes', '') <> '' AND fingerprints->>'attributes' NOT LIKE 'a2:%')
             OR (COALESCE(agreed->>'attributes', '') <> '' AND agreed->>'attributes' NOT LIKE 'a2:%')
          LIMIT ${CHUNK}`;
    if (rows.length === 0) return { upgraded, pending: false };
    const copies = await db.channelCopy.findMany({
      where: { publicationId: { in: rows.map((r) => r.publicationId) } },
      select: { publicationId: true, attributes: true, fingerprints: true, agreed: true, rejections: true, publication: { select: { attributes: true } } },
    });
    const updates = copies.flatMap((copy) => {
      const prints = parseFingerprints(copy.fingerprints);
      const agreed = parseFingerprints(copy.agreed);
      const rejections = parseRejections(copy.rejections);
      const moved = upgradeAttributePrints({ app: parseNameValueList(copy.publication.attributes), channel: parseNameValueList(copy.attributes), prints, agreed, rejected: rejections.attributes?.fingerprint });
      if (!moved) return [];
      if (rejections.attributes && moved.rejected) rejections.attributes.fingerprint = moved.rejected;
      return [{ publicationId: copy.publicationId, data: { fingerprints: { ...prints, attributes: moved.print }, agreed: { ...agreed, ...(moved.agreed !== undefined ? { attributes: moved.agreed } : {}) }, rejections } }];
    });
    // Varias a la vez: son muchas y cada una es un pedido corto.
    for (let i = 0; i < updates.length; i += 10) {
      await Promise.all(updates.slice(i, i + 10).map((u) => db.channelCopy.update({ where: { publicationId: u.publicationId }, data: u.data })));
      upgraded += Math.min(10, updates.length - i);
      if (opts.budgetMs !== undefined && Date.now() - started > opts.budgetMs) return { upgraded, pending: true };
    }
    // Nada para cambiar en una tanda que sí tenía viejas: no se sigue dando vueltas.
    if (updates.length === 0) return { upgraded, pending: false };
  }
}

// El 4/12/2026, entre estas horas, una regla que duró minutos trajo del canal datos de catálogo que estaban para
// elegir y pisó los de la app. Esas tomas se deshacen: vuelve lo que tenía la app y queda para elegir.
const MISTAKEN_TAKES = { from: new Date('2026-12-04T14:27:00Z'), to: new Date('2026-12-04T15:30:00Z') };

/** Deshace las tomas de datos de catálogo hechas por error en esa ventana. Devuelve cuántas deshizo. */
export async function undoMistakenTakes(db: Db): Promise<number> {
  const events = await db.channelSyncChange.findMany({
    where: { field: 'attributes', kind: 'TAKEN', createdAt: { gte: MISTAKEN_TAKES.from, lte: MISTAKEN_TAKES.to } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, publicationId: true, before: true, after: true },
  });
  let undone = 0;
  for (const e of events) {
    const pub = await db.publication.findUnique({ where: { id: e.publicationId }, select: { attributes: true, channelCopy: { select: { agreed: true } } } });
    if (!pub) continue;
    const before = parseNameValueList(e.before);
    // Solo si la app sigue con lo que trajo: si después alguien lo cambió, no se toca. Y si ya se deshizo, tampoco.
    if (before.length === 0 || fingerprint('attributes', parseNameValueList(pub.attributes)) !== fingerprint('attributes', parseNameValueList(e.after))) continue;
    await db.$transaction(async (tx) => {
      await tx.publication.update({ where: { id: e.publicationId }, data: { attributes: before } });
      if (pub.channelCopy) await tx.channelCopy.update({ where: { publicationId: e.publicationId }, data: { agreed: { ...parseFingerprints(pub.channelCopy.agreed), attributes: 'a2:deshecho' } } });
      await tx.channelSyncChange.create({
        data: { publicationId: e.publicationId, field: 'attributes', kind: 'CHOSE_APP', before: asJson(parseNameValueList(e.after)), after: asJson(before), message: 'Se deshizo una toma del canal hecha por error el 4/12: vuelve lo que tenía la app, y queda para elegir.' },
      });
    });
    undone++;
  }
  return undone;
}

export async function syncAllStores(db: Db, opts: { budgetMs: number; now?: () => Date }): Promise<{ pending: boolean; stores: SyncProgress[] }> {
  await undoMistakenTakes(db).catch((e) => console.error('Sincronización: no se pudieron deshacer las tomas hechas por error.', e instanceof Error ? e.message : e));
  // Antes de leer nada: lo guardado con la comparación vieja de los datos de catálogo pasa a la nueva.
  await upgradeCatalogPrints(db, { budgetMs: 15_000 }).catch((e) => console.error('Sincronización: no se pudieron pasar las huellas de los datos de catálogo.', e instanceof Error ? e.message : e));
  const clock = opts.now ?? (() => new Date());
  const started = clock().getTime();
  const out: SyncProgress[] = [];
  let pending = false;
  for (const store of await syncableStores(db)) {
    const left = opts.budgetMs - (clock().getTime() - started);
    const run = await startSync(db, { storeId: store.id, trigger: 'SCHEDULE', now: clock() });
    if (!run) continue;
    if (left <= 0) {
      pending = true;
      continue;
    }
    const step = await runSyncStep(db, run.id, { budgetMs: left, now: clock });
    out.push(step);
    if (step.status === 'RUNNING') pending = true;
  }
  return { pending, stores: out };
}

/**
 * Lee una sola publicación del canal, con su descripción, y la guarda como en
 * una pasada. Sirve para ver enseguida algo que se cambió allá, y para
 * confirmar lo que se subió. Devuelve los datos que tomó, o null si el canal
 * no la devolvió.
 */
export async function readOne(db: Db, args: { accountId: string; publicationId: string; now?: Date }): Promise<FaceField[] | null> {
  const now = args.now ?? new Date();
  const p = await db.publication.findFirst({
    where: { id: args.publicationId, product: { accountId: args.accountId } },
    select: {
      id: true,
      externalId: true,
      variantListings: true,
      channelCopy: { select: { details: true } },
      store: { select: { id: true, channel: { select: { kind: true, name: true } }, account: { select: { timezone: true } } } },
    },
  });
  if (!p) throw new SyncError('La publicación no está en la cuenta.');
  if (!p.externalId) throw new SyncError('Todavía no está publicada: no hay nada para leer del canal.');
  const listings = getChannelListings(p.store.channel.kind);
  const adapter = getChannelAdapter(p.store.channel.kind, p.store.channel.name);
  if (!listings) throw new SyncError(`Todavía no se pueden leer las publicaciones de ${adapter.name}.`);
  const externalId = p.externalId;
  const family = parseVariantListings(p.variantListings);
  const others = family.length >= 2 ? family.map((v) => v.externalId).filter((id) => id !== externalId) : [];
  const result = await withAccessToken(db, p.store.id, async (token, userId) => {
    const read = await listings.readListings(token, userId, [externalId], { description: () => true });
    return {
      ...read,
      members: await readVariantListings(listings, token, userId, others),
      families: await readFamiliesFor(listings, token, userId, read.listings, () => p.channelCopy?.details, now),
    };
  });
  const read = result.listings.find((l) => l.externalId === externalId);
  const listing = read && family.length >= 2 ? familyListing(read, family, result.members) : read;
  if (!listing) {
    await db.channelCopy.updateMany({ where: { publicationId: p.id, missingSince: null }, data: { missingSince: now } });
    return null;
  }
  const ctx = { syncId: null, adapter, day: dayIn(p.store.account.timezone, now), now };
  return db.$transaction((tx) => applyListing(tx, ctx, p.id, listing, true, familyFor(result.families, read!)));
}

// ───────────────────────────── Elegir ─────────────────────────────

export type ChoiceSide = 'channel' | 'app';

/**
 * Elige en los datos que estaban para elegir. Con channel, la app toma lo del
 * canal. Con app, lo de la app queda como borrador para subir. En los dos
 * casos lo acordado pasa a ser lo que está en el canal.
 */
export async function chooseFaces(
  db: Db,
  args: { accountId: string; publicationIds: string[]; side: ChoiceSide; fields?: FaceField[]; userId: string | null },
): Promise<{ publications: number; fields: number }> {
  const fields = args.fields ?? [...FACE_FIELDS];
  let publications = 0;
  let changed = 0;
  for (const publicationId of args.publicationIds) {
    const n = await db.$transaction(async (tx) => {
      const p = await tx.publication.findFirst({
        where: { id: publicationId, product: { accountId: args.accountId } },
        select: {
          title: true,
          description: true,
          attributes: true,
          media: true,
          price: true,
          installments: true,
          discount: true,
          quantities: true,
          warranty: true,
          channelCopy: {
            select: { title: true, description: true, attributes: true, photos: true, photoIds: true, variations: true, price: true, installments: true, discount: true, quantity: true, warranty: true, fingerprints: true, agreed: true, missingSince: true },
          },
        },
      });
      const copy = p?.channelCopy;
      if (!p || !copy || copy.missingSince) return 0;
      const app = faceValues(p);
      const channel = channelFaceValues(copy);
      const { channel: prints, agreed } = storedPrints(copy);
      const pending = faceSummary(fingerprintsOf(app), copy).choose.filter((f) => fields.includes(f));
      if (pending.length === 0) return 0;
      let update: Prisma.PublicationUpdateInput = {};
      for (const field of pending) {
        agreed[field] = prints[field] ?? '';
        if (args.side === 'channel') update = { ...update, ...writeFace(field, channel[field]) };
        await tx.channelSyncChange.create({
          data: {
            publicationId,
            field,
            kind: args.side === 'channel' ? 'CHOSE_CHANNEL' : 'CHOSE_APP',
            before: asJson(app[field]),
            after: asJson(args.side === 'channel' ? channel[field] : app[field]),
            userId: args.userId,
          },
        });
      }
      if (Object.keys(update).length > 0) await tx.publication.update({ where: { id: publicationId }, data: update });
      await tx.channelCopy.update({ where: { publicationId }, data: { agreed } });
      return pending.length;
    });
    if (n > 0) {
      publications++;
      changed += n;
    }
  }
  // El globo de Sincronización, al momento.
  if (changed > 0) {
    const stores = await db.publication.findMany({ where: { id: { in: args.publicationIds }, product: { accountId: args.accountId } }, select: { storeId: true } });
    await refreshSyncBadge(db, stores.map((s) => s.storeId)).catch((e) => console.error('No se pudo contar el globo de Sincronización', e instanceof Error ? e.message : e));
  }
  return { publications, fields: changed };
}

/** Descarta el borrador de esos datos: la app vuelve a tener lo que está en el canal. */
export async function discardDrafts(
  db: Db,
  args: { accountId: string; publicationId: string; fields?: FaceField[]; userId: string | null },
): Promise<FaceField[]> {
  return db.$transaction(async (tx) => {
    const p = await tx.publication.findFirst({
      where: { id: args.publicationId, product: { accountId: args.accountId } },
      select: {
        title: true,
        description: true,
        attributes: true,
        media: true,
        price: true,
        installments: true,
        discount: true,
        quantities: true,
        warranty: true,
        channelCopy: {
          select: { title: true, description: true, attributes: true, photos: true, photoIds: true, variations: true, price: true, installments: true, discount: true, quantity: true, warranty: true, fingerprints: true, agreed: true, missingSince: true },
        },
      },
    });
    const copy = p?.channelCopy;
    if (!p || !copy || copy.missingSince) return [];
    const app = faceValues(p);
    const channel = channelFaceValues(copy);
    const drafts = faceSummary(fingerprintsOf(app), copy).draft.filter((f) => !args.fields || args.fields.includes(f));
    let update: Prisma.PublicationUpdateInput = {};
    for (const field of drafts) {
      update = { ...update, ...writeFace(field, channel[field]) };
      await tx.channelSyncChange.create({
        data: { publicationId: args.publicationId, field, kind: 'DISCARDED', before: asJson(app[field]), after: asJson(channel[field]), userId: args.userId },
      });
    }
    if (drafts.length > 0) await tx.publication.update({ where: { id: args.publicationId }, data: update });
    return drafts;
  });
}
