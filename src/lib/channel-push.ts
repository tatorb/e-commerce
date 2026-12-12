import { loadSavedCategories } from '@/lib/catalog-categories';
import type { PrismaClient } from '@/generated/prisma/client';
import { Prisma } from '@/generated/prisma/client';
import { getChannelAdapter } from '@/channels';
import {
  getChannelPublisher,
  PUBLISH_FIELDS,
  PublishError,
  type ChannelAttributeUpdate,
  type ChannelPublisher,
  type PublishField,
} from '@/channels/publish';
import { ConnectError } from '@/channels/connect';
import type { ChannelAdapter } from '@/channels/types';
import { titlesNotPushed } from '@/lib/title-push-state';
import { CatalogError, channelFichaOf, cleanCatalogValue, fichaChanges, findField, normalizeText, type FichaChange } from '@/domain/catalog-data';
import {
  attributeDiff,
  channelFaceValues,
  discountText,
  FACE_FIELDS,
  faceSummary,
  faceValues,
  fingerprint,
  fingerprintsOf,
  mergeAttributes,
  parseFingerprints,
  parseRejections,
  RENEWAL_FAILED,
  type FaceField,
  type FaceValues,
} from '@/domain/channel-sync';
import { channelPhotos, parseVariantListings, parseVariations, variantKey, withMarks, type ChannelVariation, type PhotoRef } from '@/domain/media';
import { quantityKey, totalQuantity, type QuantityLine } from '@/domain/quantities';
import { needsReactivation } from '@/domain/channel-status';
import { parseNameValueList, type NameValue } from '@/domain/name-value';
import { writeContentField } from '@/domain/content';
import { LATEST_MEASUREMENTS } from '@/domain/measurements';
import { resolveTitleLock } from '@/domain/title-lock';
import { channelFamilyNameOf } from '@/domain/families';
import { FAMILY_LOCK_SELECT, OPTIONS_LOCK_SELECT, titleLockFromData } from '@/lib/family-lock';
import { isInstallmentPlan, planLabel } from '@/domain/pricing';
import { LIVE_OPTION } from '@/domain/sale-options';
import { WARRANTY_TYPE_LABEL, type Warranty } from '@/domain/warranty';
import { checkTitle } from '@/domain/titles';
import { readOne } from '@/lib/channel-sync';
import { sendPendingSku, type SkuOutcome } from '@/lib/publication-measure';
import { photoOriginsOf, photoSiblings, picturesFor } from '@/lib/media';
import { saveSentTextCodes, sentTextCodes } from '@/lib/text-images/channel-codes';
import { withAccessToken } from '@/lib/connections';
import { listingTargets } from '@/lib/variant-listings';
import { loadTitleRules } from '@/lib/title-rules';
import { STOCK_MANAGED, stockManaged } from '@/lib/stock-plan';
import { afterRestock } from '@/lib/restock';
import { CampaignError, matchesCampaign, pendingCampaigns, sendPendingCampaigns, type CampaignOutcome } from '@/lib/channel-campaigns';

// Subir al canal el borrador de una publicación: lo que cambió en la app y
// todavía no está allá. Antes de subir se revisa lo mismo que en la app (el
// título bloqueado y las reglas de título); si el canal no acepta un dato,
// queda anotado el motivo. Después de subir, se vuelve a leer la publicación
// para confirmar. Recibe la base por parámetro para poder probarlo.

type Db = PrismaClient;

export class PushError extends Error {}

const isPublishable = (f: FaceField): f is PublishField => (PUBLISH_FIELDS as string[]).includes(f);

const asJson = (v: unknown) => (v === null || v === undefined ? Prisma.JsonNull : (v as Prisma.InputJsonValue));

const LOCKED_TITLE =
  'El título está bloqueado porque la publicación tiene ventas: el canal no deja cambiarlo. Para probar uno nuevo, decidí en el paso Título si se prueba en una copia con cuotas.';

/**
 * Por qué no se pueden subir esas cuotas, si choca con las opciones de venta
 * de la medida: la forma de cobro de otra opción no se cambia, y dos opciones
 * vivas con la misma forma de cobro hacen que el canal apague una. Null si se puede.
 */
export async function planClash(db: Db, p: { id: string; mainOptionId: string | null }, plan: number): Promise<string | null> {
  if (p.mainOptionId) return 'Es otra opción de venta de la medida: su forma de cobro es la que la distingue y no se cambia desde la app.';
  const others = await db.publication.findMany({
    where: { mainOptionId: p.id },
    select: { externalId: true, installments: true, channelStatus: true, channelCopy: { select: { installments: true, status: true, statusBlocked: true } } },
  });
  // Una frenada por el canal no cuenta: no se vende.
  const same = others.find(
    (o) => (o.channelCopy?.installments ?? o.installments) === plan && LIVE_OPTION.includes(o.channelCopy?.status ?? o.channelStatus) && !o.channelCopy?.statusBlocked,
  );
  return same ? `${same.externalId ?? 'Otra opción de venta'} ya tiene ${planLabel(plan).toLowerCase()}: con dos opciones iguales, el canal apaga una.` : null;
}

async function loadForPush(db: Db, accountId: string, publicationId: string) {
  const p = await db.publication.findFirst({
    where: { id: publicationId, product: { accountId } },
    select: {
      id: true,
      productId: true,
      product: { select: { brand: true, partNumber: true, origin: true } },
      externalId: true,
      variantListings: true,
      variantKey: true,
      mainOptionId: true,
      channelStatus: true,
      title: true,
      description: true,
      attributes: true,
      media: true,
      price: true,
      installments: true,
      discount: true,
      quantities: true,
      warranty: true,
      titleLockedManual: true,
      store: { select: { id: true, channel: { select: { id: true, kind: true, name: true } }, connection: { select: { status: true } } } },
      measurements: { orderBy: { takenAt: 'desc' }, take: LATEST_MEASUREMENTS, select: { metrics: true } },
      family: FAMILY_LOCK_SELECT,
      ...OPTIONS_LOCK_SELECT,
      channelCopy: {
        select: {
          title: true,
          description: true,
          attributes: true,
          fingerprints: true,
          agreed: true,
          rejections: true,
          missingSince: true,
          status: true,
          categoryId: true,
          attributeIds: true,
          photos: true,
          photoIds: true,
          photoOrigins: true,
          variations: true,
          details: true,
          price: true,
          installments: true,
          discount: true,
          discountUntil: true,
          quantity: true,
          warranty: true,
          stockInChannel: true,
          flex: true,
          statusNeedsFix: true,
          statusBlocked: true,
        },
      },
    },
  });
  if (!p) throw new PushError('La publicación no está en la cuenta.');
  return p;
}

type Loaded = Awaited<ReturnType<typeof loadForPush>>;

/** Si el título de la publicación está bloqueado, por ventas o a mano. */
export async function isTitleLocked(db: Db, accountId: string, publicationId: string): Promise<boolean> {
  return titleLocked(await loadForPush(db, accountId, publicationId));
}

function titleLocked(p: Loaded): boolean {
  const adapter = getChannelAdapter(p.store.channel.kind, p.store.channel.name);
  return resolveTitleLock(titleLockFromData(adapter, p), p.titleLockedManual, Boolean(p.externalId)).locked === true;
}

/** Hace lo mismo en cada publicación del canal, en orden. Si una no lo acepta, se corta ahí. */
async function eachTarget(p: Pick<Loaded, 'externalId' | 'variantListings'>, run: (externalId: string) => Promise<void>): Promise<void> {
  for (const id of listingTargets(p)) await run(id);
}

/**
 * Pone el descuento en cada publicación del canal. Devuelve hasta cuándo dura:
 * si cada una tiene su fin, el primero.
 */
async function setDiscounts(
  db: Db,
  p: Pick<Loaded, 'externalId' | 'variantListings'> & { store: { id: string } },
  publisher: ChannelPublisher,
  discount: { pct: number; listPrice: number },
  now: Date,
): Promise<Date | null> {
  let until: Date | null = null;
  await withAccessToken(db, p.store.id, (token) =>
    eachTarget(p, async (id) => {
      const end = (await publisher.setDiscount(token, id, discount, now)).until;
      if (end && (!until || end < until)) until = end;
    }),
  );
  return until;
}

/** Lo que guarda la copia del canal del descuento que subió la app: con 0 no hay nada que renovar. */
const discountDates = (pct: number, until: Date | null, now: Date) =>
  pct > 0 && until ? { discountUntil: until, discountSentAt: now } : { discountUntil: null, discountSentAt: null };

const names = (list: string[]) => (list.length <= 1 ? list.join('') : `${list.slice(0, -1).join(', ')} y ${list[list.length - 1]}`);

function parseAttributeIds(raw: unknown): Record<string, { id: string; multiple: boolean }> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, { id: string; multiple: boolean }> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const v = value as { id?: unknown; multiple?: unknown } | null;
    if (v && typeof v.id === 'string') out[key] = { id: v.id, multiple: v.multiple === true };
  }
  return out;
}

/**
 * Qué datos de catálogo se suben: los que cambiaron o son nuevos en la app,
 * con el código de su campo en el canal. Sale de la categoría que tiene la
 * publicación en el canal o, si la app no la conoce, de lo que se leyó. Lo que
 * no se puede subir vuelve en problems, con el motivo.
 */
function planAttributes(
  app: FaceValues,
  channel: FaceValues,
  copy: { categoryId: string | null; attributeIds: unknown },
  adapter: ChannelAdapter,
): { updates: ChannelAttributeUpdate[]; sent: NameValue[]; removed: NameValue[]; problems: string[]; channelOnly: NameValue[] } {
  const diff = attributeDiff(app.attributes, channel.attributes);
  const category = copy.categoryId ? (adapter.catalog?.category(copy.categoryId) ?? null) : null;
  const own = category?.fields.filter((f) => !f.fromProduct) ?? [];
  const ids = parseAttributeIds(copy.attributeIds);
  const plan = { updates: [] as ChannelAttributeUpdate[], sent: [] as NameValue[], removed: [] as NameValue[], problems: [] as string[], channelOnly: [] as NameValue[] };
  const unknown: string[] = [];
  for (const a of [...diff.changed.map((c) => ({ name: c.name, value: c.to })), ...diff.added]) {
    const field = findField(own, a.name);
    if (field) {
      try {
        plan.updates.push({ id: field.id, value: cleanCatalogValue(field, a.value) ?? a.value, multiple: Boolean(field.multiple) });
        plan.sent.push(a);
      } catch (e) {
        if (!(e instanceof CatalogError)) throw e;
        plan.problems.push(e.message);
      }
      continue;
    }
    const known = ids[normalizeText(a.name)];
    if (known) {
      plan.updates.push({ id: known.id, value: a.value, multiple: known.multiple });
      plan.sent.push(a);
    } else if (category?.fields.some((f) => f.fromProduct && normalizeText(f.label) === normalizeText(a.name))) {
      plan.problems.push(`${a.name} sale de la ficha del producto: no se sube desde los datos de catálogo.`);
    } else unknown.push(a.name);
  }
  if (unknown.length > 0) {
    plan.problems.push(`${names(unknown.map((n) => `«${n}»`))} no ${unknown.length > 1 ? 'son campos' : 'es un campo'} de la categoría en ${adapter.name}.`);
  }
  // Lo que la app sacó (save_catalog_data con null) y sigue en el canal: si es un campo del formulario, se borra allá.
  const keep: NameValue[] = [];
  for (const a of diff.removed) {
    const field = findField(own, a.name);
    if (field) {
      plan.updates.push({ id: field.id, value: '', multiple: Boolean(field.multiple), remove: true });
      plan.removed.push(a);
    } else keep.push(a);
  }
  // Lo que el canal tiene y no es un campo del formulario de la categoría no se puede cambiar desde la app: no frena
  // la subida ni cuenta como diferencia. La lectura lo toma del canal.
  plan.channelOnly = keep;
  return plan;
}

/** Sube las cantidades: si el canal guarda cada medida aparte, cada una lleva la suya. */
export async function sendQuantities(
  db: Db,
  p: { externalId: string | null; variantListings: unknown; store: { id: string } },
  publisher: ChannelPublisher,
  lines: QuantityLine[],
): Promise<void> {
  const family = parseVariantListings(p.variantListings);
  await withAccessToken(db, p.store.id, async (token) => {
    if (family.length >= 2) {
      for (const [i, v] of family.entries()) {
        const line = lines.find((l) => l.key === quantityKey(v, i));
        if (line) await publisher.setQuantity(token, v.externalId, [{ key: '', quantity: line.quantity }]);
      }
    } else await publisher.setQuantity(token, p.externalId!, lines.map((l) => ({ key: l.key, quantity: l.quantity })));
  });
}

/** La cara del canal después de subir las cantidades: el total y la de cada medida. */
export function quantityCopy(rawVariations: unknown, lines: QuantityLine[]): Prisma.ChannelCopyUpdateInput {
  const byKey = new Map(lines.map((l) => [l.key, l.quantity]));
  const variations = parseVariations(rawVariations).map((v, i) => ({ ...v, quantity: byKey.get(quantityKey(v, i)) ?? v.quantity ?? null }));
  const known = variations.every((v) => v.quantity !== null);
  return variations.length > 0 ? { variations, quantity: known ? variations.reduce((sum, v) => sum + (v.quantity ?? 0), 0) : null } : { quantity: totalQuantity(lines) };
}

export type PushResult = {
  sent: FaceField[];
  // Lo que no se subió, con el motivo: lo que el canal no aceptó y lo que la app no dejó subir.
  rejected: { field: FaceField; message: string }[];
  // Si se pudo volver a leer la publicación después de subir.
  confirmed: boolean;
  // Las campañas pedidas desde el Pipeline: a cuáles se sumó o de cuáles salió, o por qué no.
  campaigns: CampaignOutcome[];
  // El SKU de la medida, si estaba en Por subir: si se mandó o por qué no.
  sku?: SkuOutcome;
  // Lo que se subió bien pero con algo que quedó afuera: qué campos no fueron y por qué.
  notes?: { field: FaceField; message: string }[];
  // Lo de la ficha que fue con los datos de catálogo, y lo que el canal no tomó al releerla.
  ficha?: { sent: FichaChange[]; notTaken: FichaChange[] };
};

/**
 * Sube el borrador de esos datos, o de todos. Solo sube lo que cambió en la
 * app; lo que cambió también en el canal hay que elegirlo antes.
 */
export async function pushDrafts(
  db: Db,
  // campaigns: si también van las campañas pedidas; sin decirlo, van cuando se sube todo.
  // sku: si también va el SKU de la medida que quedó para mandar; sin decirlo, va cuando se sube todo.
  // onlyCampaigns: de las campañas pedidas, solo esas (por su ref o su nombre); las demás quedan en Por subir.
  // force: esos datos se mandan como están en la app aunque el canal también haya cambiado o ya parezca igual. Es para lo
  // que maneja la app sola, como el descuento propio del almanaque: no hay nada que elegir, manda la app.
  args: { accountId: string; publicationId: string; fields?: FaceField[]; campaigns?: boolean; onlyCampaigns?: string[]; sku?: boolean; userId: string | null; now?: Date; force?: FaceField[] },
): Promise<PushResult> {
  const now = args.now ?? new Date();
  const p = await loadForPush(db, args.accountId, args.publicationId);
  const channelName = p.store.channel.name;
  const publisher = getChannelPublisher(p.store.channel.kind);
  // Las categorías que se trajeron del canal, para conocer su formulario.
  await loadSavedCategories(db, p.store.channel.kind);
  if (!p.externalId) throw new PushError(`Todavía no está publicada en ${channelName}: primero hay que crearla allá.`);
  if (!publisher) throw new PushError(`Todavía no se pueden subir cambios a ${channelName}.`);
  if (p.store.connection?.status !== 'ACTIVE') throw new PushError(`La tienda no está conectada con ${channelName}: conectala en Conexión.`);
  const copy = p.channelCopy;
  if (!copy) throw new PushError(`Primero hay que leerla de ${channelName}.`);
  if (copy.missingSince) throw new PushError(`${channelName} no la devuelve: puede estar borrada o ser de otra cuenta.`);
  // A una finalizada, eliminada o en revisión no se le sube nada: el canal la rechaza o la cambia sin avisar.
  // Si está en revisión porque el canal pide corregirla, sí: al subir la corrección, se reactiva.
  if (copy.status === 'CLOSED' || copy.status === 'DELETED') throw new PushError(`Está finalizada en ${channelName}: no se le sube nada. Si la medida tiene otra opción de venta viva, hacé esa la principal.`);
  if (copy.status === 'UNDER_REVIEW' && !copy.statusNeedsFix) throw new PushError(`${channelName} la está revisando: no se le sube nada hasta que termine.`);
  if (copy.statusBlocked) throw new PushError(`${channelName} la frenó: no se le sube nada. Si la medida tiene otra opción de venta viva, hacé esa la principal.`);

  const app = faceValues(p);
  const channel = channelFaceValues(copy);
  const appPrints = fingerprintsOf(app);
  const summary = faceSummary(appPrints, copy);
  const adapter = getChannelAdapter(p.store.channel.kind, p.store.channel.name);
  // Marca, número de pieza y origen salen de la ficha: si el canal tiene otro, van con los datos de catálogo.
  const ficha = fichaChanges(p.product, channelFichaOf(copy.details), adapter.catalog?.productFieldIds);
  // Si los datos de catálogo propios cambiaron en la app, o solo va lo de la ficha.
  const ownAttributes = summary.draft.includes('attributes') || summary.choose.includes('attributes');
  if (ficha.length > 0 && !summary.draft.includes('attributes') && !summary.choose.includes('attributes')) summary.draft.push('attributes');
  // Un título aprobado que no está en el canal se sube, aunque lo acordado diga otra cosa.
  if (!summary.draft.includes('title') && !summary.choose.includes('title')) {
    const notPushed = (await titlesNotPushed(db, { accountId: args.accountId, publicationIds: [p.id] })).get(p.id);
    if (notPushed?.kind === 'sin_subir') summary.draft.push('title');
  }
  for (const f of args.force ?? []) {
    summary.choose = summary.choose.filter((x) => x !== f);
    if (!summary.draft.includes(f)) summary.draft.push(f);
  }
  const wanted = args.fields ?? [...summary.draft, ...summary.choose];
  const result: PushResult = { sent: [], rejected: [], confirmed: false, campaigns: [] };
  // Si van las campañas pedidas y alguna frena el descuento propio, el descuento no se manda: chocarían.
  const withCampaigns = args.campaigns ?? !args.fields;
  const pauser = withCampaigns
    ? ((await pendingCampaigns(db, [p.id])).find((c) => c.action === 'join' && c.pausesOwnDiscount && (!args.onlyCampaigns || matchesCampaign(c, args.onlyCampaigns))) ?? null)
    : null;

  // Anota lo que no se subió y por qué, mientras la app tenga ese mismo valor.
  const reject = async (field: FaceField, message: string) => {
    result.rejected.push({ field, message });
    const rejections = parseRejections(copy.rejections);
    rejections[field] = { message, at: now.toISOString(), fingerprint: appPrints[field] };
    await db.channelCopy.update({ where: { publicationId: p.id }, data: { rejections } });
    copy.rejections = rejections;
  };

  // Ya está en el canal: la cara del canal y lo acordado pasan a ser lo que se subió.
  // Si el canal lo guardó un poco distinto, la lectura de confirmación lo trae.
  const accept = async (field: FaceField, value: string | NameValue[] | QuantityLine[] | Warranty, extra: Prisma.ChannelCopyUpdateInput = {}, note: string | null = null) => {
    const print = fingerprint(field, value);
    await db.$transaction(async (tx) => {
      const current = await tx.channelCopy.findUniqueOrThrow({ where: { publicationId: p.id }, select: { fingerprints: true, agreed: true, rejections: true } });
      const rejections = parseRejections(current.rejections);
      delete rejections[field];
      await tx.channelCopy.update({
        where: { publicationId: p.id },
        data: {
          // Las cantidades van en extra: el total y la de cada medida.
          ...(field === 'quantity' ? {} : { [field]: field === 'installments' ? Number(value) : value }),
          ...extra,
          fingerprints: { ...parseFingerprints(current.fingerprints), [field]: print },
          agreed: { ...parseFingerprints(current.agreed), [field]: print },
          rejections,
        },
      });
      await tx.channelSyncChange.create({
        data: {
          publicationId: p.id,
          field,
          kind: 'SENT',
          before: (channel[field] ?? Prisma.JsonNull) as Prisma.InputJsonValue,
          after: value as Prisma.InputJsonValue,
          // Se subió, con un aviso: lo que no fue y por qué. Una sola línea en el Registro.
          message: note,
          userId: args.userId,
        },
      });
      // Las cantidades vuelven a seguir a las del canal, que ya son esas.
      if (field === 'quantity') await tx.publication.update({ where: { id: p.id }, data: { quantities: Prisma.DbNull } });
    });
    copy.rejections = parseRejections(copy.rejections);
    delete (copy.rejections as Record<string, unknown>)[field];
    result.sent.push(field);
  };

  // Cada intento que no se subió queda en el historial, con el motivo.
  const logRejected = async () => {
    if (result.rejected.length === 0) return;
    await db.channelSyncChange.createMany({
      data: result.rejected.map((r) => ({
        publicationId: p.id,
        field: r.field,
        kind: 'REJECTED' as const,
        before: asJson(channel[r.field]),
        after: asJson(app[r.field]),
        message: r.message,
        userId: args.userId,
      })),
    });
  };

  // En el orden de las caras: el precio antes que las cuotas y el descuento. El
  // canal calcula el descuento sobre el precio: si el precio cambia, el
  // descuento que ya estaba se vuelve a subir.
  const fields = FACE_FIELDS.filter((f) => wanted.includes(f) || (f === 'discount' && wanted.includes('price')));
  let resendDiscount = false;
  // Los datos de catálogo que se mandaron a borrar: la relectura confirma que el canal los borró.
  let toDelete: NameValue[] = [];
  // La cantidad que repone stock a una publicación frenada sin stock, si se sube.
  let restock: QuantityLine[] | null = null;
  let current: FaceField | null = null;
  try {
    for (const field of fields) {
      current = field;
      const resend = field === 'discount' && resendDiscount && (app.discount === channel.discount || summary.draft.includes(field));
      if (!wanted.includes(field) && !resend) continue;
      if (summary.choose.includes(field)) {
        result.rejected.push({ field, message: `Cambió también en ${channelName}: primero elegí cuál queda.` });
        continue;
      }
      if ((!summary.draft.includes(field) && !resend) || !isPublishable(field)) continue;
      if (field === 'photos') {
        await pushPhotos(db, { p, publisher, refs: app.photos ?? [], before: channel.photos ?? [], userId: args.userId, accountId: args.accountId, reject });
        if (!result.rejected.some((r) => r.field === 'photos')) result.sent.push('photos');
        continue;
      }
      let send: () => Promise<void>;
      let value: string | NameValue[] | QuantityLine[] | Warranty;
      let problems: string[] = [];
      let extra: Prisma.ChannelCopyUpdateInput = {};
      if (field === 'attributes') {
        const plan = !ownAttributes ? { updates: [], sent: [], removed: [], problems: [], channelOnly: [] } : planAttributes(app, channel, copy, adapter);
        problems = plan.problems;
        // Lo que la ficha tiene vacío se borra en el canal.
        const updates = [...plan.updates, ...ficha.map((f) => (f.to === null ? { id: f.id, value: '', multiple: false, remove: true } : { id: f.id, value: f.to, multiple: false }))];
        if (updates.length === 0) {
          // Lo único distinto es algo que el canal tiene y no es del formulario: no hay nada que subir ni que elegir.
          // Se vuelve a leer, que lo toma del canal y deja de marcarla.
          if (problems.length === 0 && plan.channelOnly.length > 0) {
            await readOne(db, { accountId: args.accountId, publicationId: p.id }).catch(() => null);
            (result.notes ??= []).push({
              field,
              message: `No había nada para subir: lo único distinto era ${names(plan.channelOnly.map((a) => `«${a.name}»`))}, que ${adapter.name} tiene por su cuenta y no es un campo del formulario de la categoría. La app lo tomó y dejó de marcarla.`,
            });
            continue;
          }
          await reject(field, problems.join(' ') || 'No hay datos de catálogo para subir.');
          continue;
        }
        const gone = new Set(plan.removed.map((a) => normalizeText(a.name)));
        value = mergeAttributes(channel.attributes, plan.sent).filter((a) => !gone.has(normalizeText(a.name)));
        if (ficha.length > 0) result.ficha = { sent: ficha, notTaken: [] };
        if (plan.removed.length > 0) toDelete = plan.removed;
        send = async () => {
          await withAccessToken(db, p.store.id, (token) => eachTarget(p, (id) => publisher.updateAttributes(token, id, updates)));
          // Lo de la ficha ya está en el canal: la relectura confirma si lo tomó.
          if (ficha.length > 0) {
            const details = { ...((copy.details ?? {}) as Record<string, unknown>), ...Object.fromEntries(ficha.map((f) => [f.field, f.to])) };
            await db.channelCopy.update({ where: { publicationId: p.id }, data: { details: details as Prisma.InputJsonValue } });
          }
        };
      } else if (field === 'price') {
        const price = Number(app.price);
        if (!app.price || !(price > 0)) {
          result.rejected.push({ field, message: 'Falta el precio: decidilo en el paso Precio.' });
          continue;
        }
        value = app.price;
        send = () => withAccessToken(db, p.store.id, (token) => eachTarget(p, (id) => publisher.updatePrice(token, id, price)));
      } else if (field === 'installments') {
        const plan = Number(app.installments);
        if (app.installments === null || !isInstallmentPlan(plan)) {
          result.rejected.push({ field, message: 'Faltan las cuotas: decidilas en el paso Precio.' });
          continue;
        }
        const clash = await planClash(db, p, plan);
        if (clash) {
          await reject(field, clash);
          continue;
        }
        value = app.installments;
        send = () => withAccessToken(db, p.store.id, (token) => eachTarget(p, (id) => publisher.setInstallments(token, id, plan)));
      } else if (field === 'discount') {
        const pct = Number(app.discount);
        if (app.discount === null || !(pct >= 0)) {
          result.rejected.push({ field, message: 'Falta el descuento: decidilo en el paso Precio.' });
          continue;
        }
        if (pauser && pct > 0) {
          result.rejected.push({
            field,
            message: `No se subió el descuento del ${pct} %: la campaña ${pauser.name} lo frena mientras esté en ella. Para que no quede pendiente, guardá 0 % en el paso Precio.`,
          });
          continue;
        }
        // Sobre el precio que quedó en el canal.
        const listPrice = Number((result.sent.includes('price') ? app.price : channel.price) ?? 0);
        value = app.discount;
        send = async () => {
          extra = discountDates(pct, await setDiscounts(db, p, publisher, { pct, listPrice }, now), now);
        };
      } else if (field === 'quantity') {
        const lines = app.quantity;
        if (!lines) continue;
        if (copy.stockInChannel) {
          result.rejected.push({ field, message: `El stock lo maneja ${channelName}, por ejemplo porque está en Full: la cantidad no se cambia desde la app.` });
          continue;
        }
        if (await stockManaged(db, p.id)) {
          result.rejected.push({ field, message: STOCK_MANAGED });
          continue;
        }
        value = lines;
        send = () => sendQuantities(db, p, publisher, lines);
        extra = quantityCopy(copy.variations, lines);
        if (needsReactivation(p.channelStatus, channel.quantity, lines)) restock = lines;
      } else if (field === 'warranty') {
        const warranty = app.warranty;
        if (!warranty) continue;
        if (warranty.type !== 'none' && (warranty.amount === null || warranty.unit === null)) {
          result.rejected.push({ field, message: `Falta el tiempo de la ${WARRANTY_TYPE_LABEL[warranty.type].toLowerCase()}, por ejemplo 15 días.` });
          continue;
        }
        value = warranty;
        // Cada publicación del canal lleva la suya: en una familia vieja con varios códigos, todas.
        send = () => withAccessToken(db, p.store.id, (token) => eachTarget(p, (id) => publisher.setWarranty(token, id, warranty)));
      } else {
        if (field === 'title' && titleLocked(p)) {
          // Queda anotado: el título aprobado figura rechazado, con el motivo, y no sin subir.
          await reject(field, LOCKED_TITLE);
          continue;
        }
        if (field === 'title') {
          const { rules } = await loadTitleRules(db, args.accountId, p.store.channel);
          const check = checkTitle(app.title ?? '', rules);
          if (check.errors.length > 0) {
            result.rejected.push({ field, message: check.errors.join(' ') });
            continue;
          }
        } else if (!app.description?.trim()) {
          result.rejected.push({ field, message: 'La descripción está vacía: el canal no deja borrarla.' });
          continue;
        }
        const text = (app[field] ?? '').trim();
        value = text;
        send = () => withAccessToken(db, p.store.id, (token) => eachTarget(p, (id) => publisher.update(token, id, field, text, { family: Boolean(p.family) || channelFamilyNameOf(p.channelCopy?.details) !== null })));
      }
      try {
        await send();
      } catch (e) {
        if (!(e instanceof PublishError)) throw e;
        await reject(field, [e.message, ...problems].join(' '));
        continue;
      }
      // Lo que quedó afuera de una subida que salió bien va como aviso de esa misma subida, no como un rechazo aparte.
      const note = problems.length > 0 ? `No fueron: ${problems.join(' ')}` : null;
      await accept(field, value, extra, note);
      if (note) {
        result.notes = [...(result.notes ?? []), { field, message: note }];
        // Lo que no fue sigue en el borrador: su motivo queda a la vista en Por subir, sin otra línea en el Registro.
        const rejections = parseRejections(copy.rejections);
        rejections[field] = { message: problems.join(' '), at: now.toISOString(), fingerprint: appPrints[field] };
        await db.channelCopy.update({ where: { publicationId: p.id }, data: { rejections } });
        copy.rejections = rejections;
      }
      if (field === 'price' && Number(app.discount) > 0) resendDiscount = true;
      // Con otro precio u otra forma de cobro en el canal, el almanaque de promociones del producto se rearma en la próxima corrida.
      if (field === 'price' || field === 'installments') await db.productPromotion.updateMany({ where: { productId: p.productId, mode: 'AUTO' }, data: { replanAt: now } });
    }
  } catch (e) {
    // Si se cortó la conexión con el canal, lo que se estaba subiendo también queda anotado.
    if (e instanceof ConnectError && current) result.rejected.push({ field: current, message: e.message });
    await logRejected().catch((err) => console.error('No se pudo anotar el intento', err instanceof Error ? err.message : err));
    throw e;
  }
  await logRejected();

  // Las campañas, después del precio: sumarse depende del precio que quedó.
  if (withCampaigns) {
    try {
      result.campaigns = await sendPendingCampaigns(db, { accountId: args.accountId, publicationId: p.id, userId: args.userId, only: args.onlyCampaigns });
    } catch (e) {
      if (!(e instanceof CampaignError)) throw e;
      result.campaigns = [{ ref: '', name: 'Campañas', kind: 'Campañas', action: 'join', price: null, ok: false, message: e.message }];
    }
  }

  // El SKU de la medida, si estaba para mandar: va con todo lo demás.
  if (args.sku ?? !args.fields) {
    const sku = await sendPendingSku(db, { accountId: args.accountId, publicationId: p.id });
    if (sku) result.sku = sku;
  }

  if (result.sent.length > 0) {
    // Desde cuándo está en el canal: el punto de partida para medir el antes y el después.
    await db.channelApplication.create({
      data: { publicationId: p.id, method: 'API', appliedAt: now, fields: result.sent, createdById: args.userId },
    });
    try {
      result.confirmed = (await readOne(db, { accountId: args.accountId, publicationId: p.id })) !== null;
      // Lo que se mandó a borrar y, releído, sigue en el canal.
      if (toDelete.length > 0 && result.confirmed) {
        const after = await db.channelCopy.findUnique({ where: { publicationId: p.id }, select: { attributes: true } });
        const still = parseNameValueList(after?.attributes).filter((a) => toDelete.some((d) => normalizeText(d.name) === normalizeText(a.name)));
        if (still.length === 0) {
          // Releído, no está. El canal a veces lo vuelve a poner a los minutos: no se da por definitivo.
          result.notes = [
            ...(result.notes ?? []),
            { field: 'attributes', message: `Se borró ${names(toDelete.map((a) => `«${a.name}»`))} y al releer ya no está. ${channelName} a veces vuelve a poner un dato borrado a los minutos, sobre todo al subir otra cosa: la app lo vigila en cada lectura y, si vuelve, no lo copia, lo deja por subir y lo avisa en volvieron_en_el_canal de get_publication.` },
          ];
        }
        if (still.length > 0) {
          const message = `${channelName} aceptó el pedido pero no borró ${names(still.map((a) => `«${a.name}»`))}: sigue ${names(still.map((a) => `«${a.value}»`))}. Puede que la categoría no deje dejarlo vacío, o que ${channelName} lo tome de su catálogo: en ese caso hay que borrarlo a mano allá, en Modificar, Características secundarias.`;
          result.rejected.push({ field: 'attributes', message });
          await db.channelSyncChange.create({ data: { publicationId: p.id, field: 'attributes', kind: 'REJECTED', before: asJson(still), after: asJson([]), message, userId: args.userId } });
        }
      }
      // Lo de la ficha que, releído, el canal no tomó: a veces lo acepta y lo deja como estaba.
      if (result.ficha && result.confirmed) {
        const after = await db.channelCopy.findUnique({ where: { publicationId: p.id }, select: { details: true } });
        result.ficha.notTaken = fichaChanges(p.product, channelFichaOf(after?.details), adapter.catalog?.productFieldIds);
        if (result.ficha.notTaken.length > 0) {
          const changed = result.ficha.notTaken.filter((f) => f.to !== null);
          const kept = result.ficha.notTaken.filter((f) => f.to === null);
          const message = [
            changed.length > 0 ? `${channelName} no tomó ${names(changed.map((f) => `${f.label.toLowerCase()} «${f.to}»`))}: sigue ${names(changed.map((f) => `«${f.from ?? 'vacío'}»`))}.` : null,
            // Aceptó el pedido de borrarlo y lo dejó igual: pasa con los datos que la categoría no deja vaciar.
            kept.length > 0 ? `${channelName} aceptó el pedido pero no borró ${names(kept.map((f) => `${f.label.toLowerCase()}`))}: sigue ${names(kept.map((f) => `«${f.from}»`))}. La categoría no deja vaciarlo, o el dato viene del catálogo de ${channelName}.` : null,
          ]
            .filter(Boolean)
            .join(' ');
          result.rejected.push({ field: 'attributes', message });
          await db.channelSyncChange.create({
            data: { publicationId: p.id, field: 'attributes', kind: 'REJECTED', before: asJson(result.ficha.notTaken.map((f) => f.from)), after: asJson(result.ficha.notTaken.map((f) => f.to)), message, userId: args.userId },
          });
        }
      }
    } catch (e) {
      console.error('No se pudo volver a leer después de subir', e instanceof Error ? e.message : e);
    }
    // Recién leída: si sigue frenada después de recibir stock, una tarea.
    if (restock && result.sent.includes('quantity')) await afterRestock(db, { publicationId: p.id, lines: restock, read: false });
  }
  return result;
}

/**
 * Sube las fotos elegidas, en orden. Si sale bien, la publicación vuelve a
 * seguir a las fotos del canal, que ya son esas, y queda anotado de qué foto
 * corregida salió cada una.
 */
async function pushPhotos(
  db: Db,
  args: {
    p: Loaded;
    publisher: ChannelPublisher;
    refs: PhotoRef[];
    before: PhotoRef[];
    userId: string | null;
    accountId: string;
    reject: (field: FaceField, message: string) => Promise<void>;
  },
): Promise<void> {
  const { p, refs } = args;
  const { pictures, origins, texts, problems, layout, sent } = await picturesFor(db, p.productId, refs, p.channelCopy, p.variantKey);
  if (problems.length > 0 || pictures.length === 0) return args.reject('photos', problems.join(' ') || 'Elegí al menos una foto.');
  let ids: string[] | null;
  // Si el canal guarda cada medida aparte, cada una lleva lo que ve el comprador en esa medida.
  const family = parseVariantListings(p.variantListings);
  let variations: ChannelVariation[] | null = null;
  try {
    if (family.length >= 2) {
      const own = family.map((v) => ({
        ...v,
        pictures: layout.variants.find((x) => variantKey(x) === variantKey(v))?.pictures ?? layout.general,
      }));
      const each = await withAccessToken(db, p.store.id, (token) => args.publisher.updateSeparatePictures(token, own, pictures));
      // El código de cada foto, por su lugar en la lista.
      const byIndex = new Map<number, string>();
      own.forEach((v, j) => {
        const valid = v.pictures.filter((i) => i >= 0 && i < pictures.length);
        each[j]?.forEach((id, k) => byIndex.set(valid[k], id));
      });
      ids = pictures.every((_, i) => byIndex.has(i)) ? pictures.map((_, i) => byIndex.get(i)!) : null;
      variations = own.map((v, j) => ({ externalId: v.externalId, sku: v.sku, measure: v.measure, photoIds: each[j] ?? [] }));
    } else {
      ids = await withAccessToken(db, p.store.id, (token) => args.publisher.updatePictures(token, p.externalId!, pictures, layout));
    }
  } catch (e) {
    if (!(e instanceof PublishError)) throw e;
    return args.reject('photos', e.message);
  }
  const known = new Map(args.before.map((r) => [r.kind === 'channel' ? r.id : '', r.kind === 'channel' ? r.url : '']));
  await db.$transaction(async (tx) => {
    const current = await tx.channelCopy.findUniqueOrThrow({
      where: { publicationId: p.id },
      select: { fingerprints: true, agreed: true, rejections: true, photoOrigins: true },
    });
    const rejections = parseRejections(current.rejections);
    delete rejections.photos;
    const data: Prisma.ChannelCopyUpdateInput = { rejections };
    // Con los códigos que devolvió el canal, la cara del canal ya tiene las fotos nuevas.
    if (ids && ids.length === pictures.length) {
      const urls = pictures.map((pic, i) => (pic.kind === 'link' ? pic.url : (known.get(ids![i]) ?? '')));
      // Con las medidas con que se subió cada una; la lectura de confirmación trae las del canal.
      const print = fingerprint(
        'photos',
        channelPhotos(urls, ids).map((ref, i) => withMarks(ref, sent[i])),
      );
      const added = Object.fromEntries(ids.flatMap((id, i) => (origins[i] ? [[id, origins[i]]] : [])));
      Object.assign(data, {
        photos: urls,
        photoIds: ids,
        ...(variations ? { variations } : {}),
        fingerprints: { ...parseFingerprints(current.fingerprints), photos: print },
        agreed: { ...parseFingerprints(current.agreed), photos: print },
        photoOrigins: { ...photoOriginsOf(current.photoOrigins), ...added },
      });
      // El código de cada imagen con texto en esta publicación: al regenerarla se reemplaza esa foto.
      await saveSentTextCodes(tx, p.id, sentTextCodes(texts, ids), new Date());
    }
    await tx.channelCopy.update({ where: { publicationId: p.id }, data });
    await tx.publication.update({ where: { id: p.id }, data: { media: Prisma.DbNull } });
    await tx.channelSyncChange.create({
      data: {
        publicationId: p.id,
        field: 'photos',
        kind: 'SENT',
        before: args.before as Prisma.InputJsonValue,
        after: refs as Prisma.InputJsonValue,
        userId: args.userId,
      },
    });
  });
  // Las que comparten las fotos en el canal también cambiaron: se vuelven a leer.
  const siblings = await photoSiblings(db, { id: p.id, productId: p.productId, storeId: p.store.id, variantKey: p.variantKey, copy: p.channelCopy });
  for (const sibling of siblings) {
    await readOne(db, { accountId: args.accountId, publicationId: sibling.id }).catch((e) =>
      console.error('No se pudo volver a leer la que comparte las fotos', sibling.externalId, e instanceof Error ? e.message : e),
    );
  }
  // Ese cambio en el canal lo hizo la app: no es un conflicto, y no hace falta subirlas otra vez desde cada una.
  await settleSharedPhotos(db, siblings.map((s) => s.id));
}

/**
 * Las publicaciones que comparten las fotos en el canal con una que la app acaba de subir: sus fotos del canal
 * cambiaron por esa subida. Quedan como acordadas y sin borrador de fotos, para que no figuren como "cambió también
 * en el canal" ni se suban de nuevo.
 */
export async function settleSharedPhotos(db: Db, publicationIds: string[]): Promise<void> {
  for (const id of publicationIds) {
    const copy = await db.channelCopy.findUnique({ where: { publicationId: id }, select: { fingerprints: true, agreed: true, rejections: true } });
    const print = copy ? parseFingerprints(copy.fingerprints).photos : undefined;
    if (!copy || !print) continue;
    const rejections = parseRejections(copy.rejections);
    delete rejections.photos;
    await db.$transaction([
      db.channelCopy.update({ where: { publicationId: id }, data: { agreed: { ...parseFingerprints(copy.agreed), photos: print }, rejections } }),
      db.publication.update({ where: { id }, data: { media: Prisma.DbNull } }),
    ]);
  }
}

/**
 * Una forma de cobro que figura "cambió también en el canal" solo porque la app subió las fotos desde otra publicación
 * con la que las comparte: sus fotos del canal cambiaron después de lo último acordado, hoy son las mismas que las de
 * esa otra, esa otra no tiene nada pendiente y lo último que pasó con sus fotos fue una subida de la app. Queda en
 * regla y devuelve el código de esa otra. Null si no es el caso.
 *
 * Nunca vale para la principal de la medida ni para una galería elegida que todavía no se subió: eso se compara con
 * las fotos que hoy tiene el canal y, si son distintas, se sube.
 */
export async function settleIfSharedPhotosMatch(db: Db, publicationId: string): Promise<string | null> {
  const p = await db.publication.findUnique({
    where: { id: publicationId },
    select: { id: true, productId: true, storeId: true, variantKey: true, mainOptionId: true, channelCopy: { select: { variations: true, details: true, photoIds: true, missingSince: true, fingerprints: true, agreed: true } } },
  });
  if (!p?.channelCopy || p.channelCopy.missingSince || !p.mainOptionId) return null;
  // Solo si sus fotos del canal cambiaron desde lo último acordado: si no cambiaron, lo que hay es un borrador sin subir.
  const channelPrint = parseFingerprints(p.channelCopy.fingerprints).photos;
  if (!channelPrint || channelPrint === parseFingerprints(p.channelCopy.agreed).photos) return null;
  const mine = JSON.stringify(p.channelCopy.photoIds ?? []);
  if (mine === '[]') return null;
  for (const s of await photoSiblings(db, { id: p.id, productId: p.productId, storeId: p.storeId, variantKey: p.variantKey, copy: p.channelCopy })) {
    const other = await db.publication.findUnique({ where: { id: s.id }, select: { media: true, channelCopy: { select: { photoIds: true, fingerprints: true, agreed: true, missingSince: true } } } });
    if (!other?.channelCopy || other.channelCopy.missingSince || other.media !== null) continue;
    const print = parseFingerprints(other.channelCopy.fingerprints).photos;
    if (!print || print !== parseFingerprints(other.channelCopy.agreed).photos) continue;
    if (JSON.stringify(other.channelCopy.photoIds ?? []) !== mine) continue;
    // Y lo último que pasó con las fotos de esa otra fue una subida de la app.
    const last = await db.channelSyncChange.findFirst({ where: { publicationId: s.id, field: 'photos' }, orderBy: { createdAt: 'desc' }, select: { kind: true } });
    if (last?.kind !== 'SENT') continue;
    await settleSharedPhotos(db, [p.id]);
    return s.externalId;
  }
  return null;
}

// ───────────────────────────── Renovar el descuento ─────────────────────────────

// Cuánto antes de que venza se vuelve a subir, para que no se corte.
const RENEW_BEFORE_MS = 24 * 60 * 60 * 1000;

export type RenewResult = { renewed: number; failed: number; pending: boolean };

/**
 * Lo que corre cada hora con la lectura del canal: el descuento que subió la
 * app y está por vencer, o ya venció, se vuelve a subir solo por otros días.
 * Es lo único que la app sube sin que nadie toque Subir, y queda en el
 * Registro. Si el canal no lo acepta, queda el motivo en Por subir y no se
 * insiste hasta que se suba a mano.
 */
export async function renewDiscounts(db: Db, opts: { budgetMs: number; now?: () => Date }): Promise<RenewResult> {
  const clock = opts.now ?? (() => new Date());
  const started = clock().getTime();
  const due = await db.channelCopy.findMany({
    where: {
      discountUntil: { lt: new Date(started + RENEW_BEFORE_MS) },
      missingSince: null,
      publication: { externalId: { not: null }, store: { connection: { status: 'ACTIVE' } } },
    },
    orderBy: { discountUntil: 'asc' },
    select: { publicationId: true, publication: { select: { product: { select: { accountId: true } } } } },
  });
  const out: RenewResult = { renewed: 0, failed: 0, pending: false };
  for (const row of due) {
    if (clock().getTime() - started > opts.budgetMs) return { ...out, pending: true };
    try {
      const r = await renewOne(db, row.publication.product.accountId, row.publicationId, clock());
      if (r === 'renewed') out.renewed++;
      else if (r === 'failed') out.failed++;
    } catch (e) {
      console.error('No se pudo renovar el descuento', row.publicationId, e instanceof Error ? e.message : e);
      // Demasiados pedidos: se sigue en la próxima pasada.
      if (e instanceof ConnectError && e.busy) return { ...out, pending: true };
    }
  }
  return out;
}

async function renewOne(db: Db, accountId: string, publicationId: string, now: Date): Promise<'renewed' | 'failed' | 'skipped'> {
  const p = await loadForPush(db, accountId, publicationId);
  const copy = p.channelCopy;
  const publisher = getChannelPublisher(p.store.channel.kind);
  if (!copy?.discountUntil || copy.missingSince || !p.externalId || !publisher) return 'skipped';
  const app = faceValues(p);
  const channel = channelFaceValues(copy);
  const appPrints = fingerprintsOf(app);
  const pct = Number(app.discount);
  // La app ya no tiene descuento: no hay nada que renovar.
  if (!(pct > 0)) {
    await db.channelCopy.update({ where: { publicationId }, data: { discountUntil: null, discountSentAt: null } });
    return 'skipped';
  }
  // Se renueva el mismo que se subió. Si en la app se cambió después, o
  // también cambió en el canal, lo decide la persona desde Por subir.
  if (faceSummary(appPrints, copy).choose.includes('discount')) return 'skipped';
  const last = await db.channelSyncChange.findFirst({
    where: { publicationId, field: 'discount', kind: { in: ['SENT', 'RENEWED'] } },
    orderBy: { createdAt: 'desc' },
    select: { after: true },
  });
  if (discountText(typeof last?.after === 'string' ? last.after : null) !== app.discount) return 'skipped';
  const rejections = parseRejections(copy.rejections);
  if (rejections.discount?.fingerprint === appPrints.discount) return 'skipped';

  const listPrice = Number(channel.price ?? 0);
  let until: Date | null;
  try {
    until = await setDiscounts(db, p, publisher, { pct, listPrice }, now);
  } catch (e) {
    if (!(e instanceof PublishError)) throw e;
    rejections.discount = { message: e.message, at: now.toISOString(), fingerprint: appPrints.discount };
    await db.$transaction([
      db.channelCopy.update({ where: { publicationId }, data: { rejections } }),
      db.channelSyncChange.create({
        data: { publicationId, field: 'discount', kind: 'REJECTED', before: asJson(channel.discount), after: asJson(app.discount), message: `${RENEWAL_FAILED}${e.message}` },
      }),
    ]);
    return 'failed';
  }
  await db.$transaction(async (tx) => {
    const current = await tx.channelCopy.findUniqueOrThrow({ where: { publicationId }, select: { fingerprints: true, agreed: true, rejections: true } });
    const left = parseRejections(current.rejections);
    delete left.discount;
    await tx.channelCopy.update({
      where: { publicationId },
      data: {
        discount: app.discount,
        ...discountDates(pct, until, now),
        fingerprints: { ...parseFingerprints(current.fingerprints), discount: appPrints.discount },
        agreed: { ...parseFingerprints(current.agreed), discount: appPrints.discount },
        rejections: left,
      },
    });
    await tx.channelSyncChange.create({
      data: { publicationId, field: 'discount', kind: 'RENEWED', before: asJson(channel.discount), after: asJson(app.discount) },
    });
  });
  return 'renewed';
}

export class DraftError extends Error {}

/**
 * Cambia el título o la descripción en la app, sin pasar por el pipeline. Queda
 * como borrador hasta que se sube. El título usa el mismo chequeo que el paso
 * Título. Devuelve los avisos del chequeo.
 */
export async function saveDraft(
  db: Db,
  args: { accountId: string; publicationId: string; field: 'title' | 'description'; value: string },
): Promise<{ warnings: string[] }> {
  const p = await loadForPush(db, args.accountId, args.publicationId);
  const value = args.field === 'title' ? args.value.replace(/\s+/g, ' ').trim() : args.value.replace(/\r\n?/g, '\n').trim();
  let warnings: string[] = [];
  if (args.field === 'title') {
    if (!value) throw new DraftError('El título no puede quedar vacío.');
    if (titleLocked(p) && p.title?.trim() && value !== p.title.trim()) throw new DraftError(LOCKED_TITLE);
    const { rules } = await loadTitleRules(db, args.accountId, p.store.channel);
    const check = checkTitle(value, rules);
    if (check.errors.length > 0) throw new DraftError(`No se guardó: ${check.errors.join(' ')}`);
    warnings = check.warnings;
  } else if (value.length > 50000) {
    throw new DraftError('La descripción puede tener hasta 50.000 caracteres.');
  }
  await db.$transaction((tx) => writeContentField(tx, { productId: p.productId, publicationId: p.id }, args.field, value || null));
  return { warnings };
}
