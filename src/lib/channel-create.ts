import type { PrismaClient } from '@/generated/prisma/client';
import { loadCompatibilitiesOnCreate, type CompatibilitiesOnCreate } from '@/lib/compatibility-on-create';
import { Prisma } from '@/generated/prisma/client';
import { getChannelAdapter } from '@/channels';
import { ConnectError } from '@/channels/connect';
import { getChannelPublisher, PublishError, type ChannelAttributeUpdate, type ChannelPicture, type ChannelPublisher } from '@/channels/publish';
import { measureAttribute, mostCommon, valueLike } from '@/domain/variant-format';
import { planLabel } from '@/domain/pricing';
import { packageState } from '@/lib/package-check';
import { mergeCatalogAttributes, normalizeText, readCatalogValues } from '@/domain/catalog-data';
import { faceValues, fingerprint, fingerprintsOf, priceText } from '@/domain/channel-sync';
import { writeToFamily } from '@/domain/family-members';
import { channelPhotos, measureText, parseMedia, type PhotoRef } from '@/domain/media';
import { parseNameValueList } from '@/domain/name-value';
import { checkTitle } from '@/domain/titles';
import { applyPendingCatalog, loadCatalogData } from '@/lib/catalog-data';
import { maxPicturesOf, overPictureLimit } from '@/lib/category-limits';
import { readOne } from '@/lib/channel-sync';
import { withAccessToken } from '@/lib/connections';
import { familyByMeasure, fillFamilyCode } from '@/lib/families';
import { measuresOf, picturesFor, soleMeasurePhotos, type Measure } from '@/lib/media';
import { categoryText, clashText } from '@/lib/channel-category';
import { saveSentTextCodes, sentTextCodes } from '@/lib/text-images/channel-codes';
import { available, isManaged } from '@/domain/stock';
import { SOURCE_SELECT, sourceOf } from '@/lib/stock-plan';
import { loadTitleRules } from '@/lib/title-rules';

// Crear en el canal una publicación que todavía no está publicada, con lo que
// tiene la app: título, descripción, categoría, datos de catálogo, fotos y la
// ficha. El precio, la cantidad y el tipo de publicación los pide el canal y se
// cargan al crearla; después se manejan allá. Si la ficha tiene varias medidas,
// se crea una publicación por medida, todas en la misma familia: comparten el
// título y el precio, salvo la que tiene el suyo, y cada una lleva su SKU, su
// cantidad y sus fotos. Antes de crear se revisa todo y se dice qué falta.
// Recibe la base por parámetro para poder probarlo.

import { warrantyLabel } from '@/domain/warranty';
import { accountWarranty, warrantyForCreate } from '@/lib/warranty';

type Db = PrismaClient;

export class CreateError extends Error {}

export type CreateCheck = { label: string; ok: boolean; detail: string; blocking: boolean };

const names = (list: string[]) => (list.length <= 1 ? list.join('') : `${list.slice(0, -1).join(', ')} y ${list[list.length - 1]}`);

/** "6 meses", "90 días" o "1 año": la garantía, si la ficha la tiene en esa forma. */
export function warrantyText(raw: string | null): string | null {
  const m = (raw ?? '').trim().match(/^(\d{1,3})\s*(d[ií]as?|mes(?:es)?|años?)$/i);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase().startsWith('d') ? (n === 1 ? 'día' : 'días') : m[2].toLowerCase().startsWith('m') ? (n === 1 ? 'mes' : 'meses') : n === 1 ? 'año' : 'años';
  return `${n} ${unit}`;
}

const fotos = (n: number) => (n === 1 ? '1 foto' : `${n} fotos`);

/** Las fotos que necesita cada publicación, o cada medida, para crearla en el canal: lo que pide el canal, una. */
export const MIN_CREATE_PHOTOS = 1;

/**
 * Una publicación para crear: la única, o la de una medida de la familia. Sin
 * id todavía no está en la app: se arma al crear, con lo de la principal.
 */
type Target = {
  id: string | null;
  key: string;
  label: string;
  sku: string | null;
  measure: string | null;
  // El suyo, si no lleva el de la familia.
  ownPrice: number | null;
  media: PhotoRef[];
};

const MEMBER_SELECT = { id: true, externalId: true, variantKey: true, price: true, ownPrice: true, media: true } as const;

async function load(db: Db, accountId: string, publicationId: string) {
  const asked = await db.publication.findFirst({
    where: { id: publicationId, product: { accountId } },
    select: { id: true, family: { select: { leadId: true } } },
  });
  if (!asked) throw new CreateError('La publicación no está en la cuenta.');
  // En una familia, lo compartido sale de la principal.
  return db.publication.findUniqueOrThrow({
    where: { id: asked.family?.leadId ?? asked.id },
    select: {
      id: true,
      title: true,
      description: true,
      attributes: true,
      media: true,
      externalId: true,
      variantKey: true,
      price: true,
      installments: true,
      discount: true,
      quantities: true,
      warranty: true,
      currency: true,
      familyId: true,
      family: { select: { members: { select: MEMBER_SELECT, orderBy: { createdAt: 'asc' } } } },
      product: { select: { id: true, warranty: true, variants: { select: { sku: true, measure: true }, orderBy: { position: 'asc' } } } },
      store: { select: { id: true, channel: { select: { id: true, kind: true, name: true } }, connection: { select: { status: true } } } },
    },
  });
}

type Loaded = Awaited<ReturnType<typeof load>>;

/** Al recrear en otra categoría una publicación suelta que ya tiene su medida: va esa medida sola. */
const soleMeasure = (p: Loaded, recreate?: boolean) => Boolean(recreate && !p.family && p.variantKey);

/**
 * Lo que falta crear y las que ya están publicadas. Con varias medidas, una por
 * medida: las de la familia sin publicar y, si la familia no tiene nada
 * publicado, las medidas de la ficha que todavía no tienen la suya.
 */
function targetsOf(p: Loaded, onlyOwn = false): { byMeasure: boolean; targets: Target[]; published: { label: string; externalId: string }[]; unknown: number } {
  const measures = measuresOf(p.product.variants);
  const media = parseMedia(p.media) ?? [];
  if (!p.family && measures.length < 2) {
    const sku = p.product.variants.find((v) => v.sku)?.sku ?? null;
    return {
      byMeasure: false,
      targets: p.externalId ? [] : [{ id: p.id, key: '', label: '', sku, measure: null, ownPrice: null, media }],
      published: [],
      unknown: 0,
    };
  }
  const members = p.family?.members ?? [{ id: p.id, externalId: p.externalId, variantKey: p.variantKey, price: p.price, ownPrice: false, media: p.media }];
  const measureOf = (key: string | null) => measures.find((m) => m.key === key) ?? null;
  // Sin familia, la publicación vende su medida elegida o la primera.
  const own = (m: (typeof members)[number]) => measureOf(m.variantKey) ?? (p.family ? null : measures[0]);
  const published = members.flatMap((m) => (m.externalId ? [{ label: own(m)?.label ?? 'Sin medida', externalId: m.externalId }] : []));
  const targets: Target[] = members
    .filter((m) => !m.externalId)
    .map((m) => {
      const measure = own(m);
      const photos = parseMedia(m.media) ?? [];
      return {
        id: m.id,
        key: measure?.key ?? `id:${m.id}`,
        label: measure?.label ?? 'Sin medida',
        sku: measure?.sku ?? null,
        measure: measure?.measure ?? null,
        ownPrice: m.ownPrice && m.price !== null ? Number(m.price) : null,
        media: p.family || !measure ? photos : soleMeasurePhotos(photos, measures, measure),
      };
    });
  // onlyOwn: se recrea una sola medida en otra categoría; las demás medidas del producto no se tocan.
  if (published.length === 0 && !onlyOwn) {
    for (const m of measures) {
      if (targets.some((t) => t.key === m.key)) continue;
      targets.push({ id: null, key: m.key, label: m.label, sku: m.sku, measure: m.measure, ownPrice: null, media: soleMeasurePhotos(media, measures, m) });
    }
  }
  const order = (t: Target) => {
    const i = measures.findIndex((m) => m.key === t.key);
    return i < 0 ? measures.length : i;
  };
  targets.sort((a, b) => order(a) - order(b));
  return { byMeasure: true, targets, published, unknown: targets.filter((t) => t.key.startsWith('id:')).length };
}

const sameLabel = (a: string, b: string) => a.trim().toLowerCase().replace(/\s+/g, ' ') === b.trim().toLowerCase().replace(/\s+/g, ' ');

/** De lo que falta crear, solo las medidas pedidas, por su nombre o por su medida ("STD", "+0,50"). Sin pedir, todas. */
function pickMeasures(targets: Target[], asked: string[] | null | undefined): Target[] {
  const wanted = (asked ?? []).map((m) => m.trim()).filter(Boolean);
  if (wanted.length === 0) return targets;
  const match = (t: Target, m: string) => sameLabel(t.label, m) || (measureText(t.measure) !== null && measureText(t.measure) === measureText(m));
  const unknown = wanted.filter((m) => !targets.some((t) => match(t, m)));
  if (unknown.length > 0) {
    throw new CreateError(`No hay una medida ${unknown.map((m) => `«${m}»`).join(', ')} para crear. ${targets.length > 0 ? `Las que faltan crear son ${names(targets.map((t) => t.label))}.` : 'No falta crear ninguna.'}`);
  }
  return targets.filter((t) => wanted.some((m) => match(t, m)));
}

/** Las fotos propias de la medida: las imágenes con texto no cuentan. */
const ownPhotos = (t: Target) => t.media.filter((r) => r.kind !== 'text').length;

/** Si las medidas se pueden crear: cada una con su medida cargada, sin repetir, y con fotos. */
function measuresCheck(measures: Measure[], targets: Target[], published: { label: string }[], unknown: number): CreateCheck {
  const unnamed = measures.filter((m) => !measureText(m.measure)).map((m) => m.label);
  const named = measures.filter((m) => measureText(m.measure));
  const repeated = named.filter((m, i) => named.findIndex((x) => measureText(x.measure) === measureText(m.measure)) !== i).map((m) => m.label);
  const problems = [
    ...(unnamed.length > 0 ? [`Cargá en la ficha la medida de ${names(unnamed)}, es lo que elige el comprador.`] : []),
    ...(repeated.length > 0 ? [`${names([...new Set(repeated)])} está más de una vez en la ficha.`] : []),
    ...(unknown > 0 ? [`${unknown === 1 ? 'Una publicación vende una medida que' : `${unknown} publicaciones venden medidas que`} ya no está en la ficha.`] : []),
  ];
  const labels = names(targets.map((t) => t.label));
  return {
    label: 'Medidas',
    ok: problems.length === 0,
    detail:
      problems.length > 0
        ? problems.join(' ')
        : published.length > 0
          ? `Falta crear ${labels}, en la familia de ${names(published.map((x) => x.label))}, que ya ${published.length === 1 ? 'está publicada' : 'están publicadas'}.`
          : `${labels}, una publicación por medida, en la misma familia. Cada una lleva su SKU, su cantidad y sus fotos.`,
    blocking: true,
  };
}

/** Cómo va la medida nueva en el canal para quedar en la misma familia que las publicadas. */
export type FamilyShape = {
  // canal: se leyó de las medidas publicadas. nueva: la familia no tiene nada publicado. sin leer: no se pudo leer del canal.
  source: 'canal' | 'nueva' | 'sin leer';
  variantName: string;
  familyName: string;
  // El valor con que va cada medida que se crea, por su clave.
  values: Record<string, string>;
  // Las medidas publicadas de donde salió.
  references: { externalId: string; measure: string | null; variantName: string | null; value: string | null; familyName: string | null; channelProductId: string | null; familyId: string | null }[];
  notes: string[];
};

const DEFAULT_VARIANT_NAME = 'Medida';
const LIVE_OUT: ('CLOSED' | 'DELETED' | 'UNPUBLISHED')[] = ['CLOSED', 'DELETED', 'UNPUBLISHED'];

/**
 * Si dos publicaciones quedaron en la misma familia del canal. Null: no se pudo saber.
 */
export async function sameChannelFamily(db: Db, aId: string, bId: string): Promise<boolean | null> {
  const pubs = await db.publication.findMany({
    where: { id: { in: [aId, bId] }, externalId: { not: null } },
    select: { id: true, externalId: true, store: { select: { id: true, channel: { select: { kind: true } } } } },
  });
  if (pubs.length !== 2 || pubs[0].store.id !== pubs[1].store.id) return null;
  const publisher = getChannelPublisher(pubs[0].store.channel.kind);
  if (!publisher?.variantInfo) return null;
  try {
    const [a, b] = await Promise.all(pubs.map((x) => withAccessToken(db, x.store.id, (token) => publisher.variantInfo!(token, x.externalId!))));
    if (!a.familyId || !b.familyId) return null;
    return a.familyId === b.familyId;
  } catch {
    return null;
  }
}

/**
 * Antes de crear una medida en una familia que ya tiene medidas publicadas: lee
 * del canal el nombre exacto de su característica de variante, cómo escriben
 * sus valores y su nombre de familia, para usar los mismos. Con otro nombre el
 * canal la deja suelta, sin selector de medida. «Medida» y el título solo
 * cuando la familia es nueva. refId: la publicación a cuya familia hay que sumarla.
 */
async function familyShape(db: Db, p: Loaded, targets: Target[], publisher: ChannelPublisher | null, refId?: string | null): Promise<FamilyShape> {
  const measures = measuresOf(p.product.variants);
  const title = p.title?.trim() ?? '';
  const plain = (source: FamilyShape['source'], notes: string[] = []): FamilyShape => ({
    source,
    variantName: DEFAULT_VARIANT_NAME,
    familyName: title,
    values: Object.fromEntries(targets.flatMap((t) => (t.measure ? [[t.key, t.measure]] : []))),
    references: [],
    notes,
  });
  const keys = new Set(targets.map((t) => t.key));
  const ids = targets.flatMap((t) => (t.id ? [t.id] : []));
  const rows = await db.publication.findMany({
    where: refId
      ? { id: refId, productId: p.product.id, externalId: { not: null } }
      : { productId: p.product.id, storeId: p.store.id, externalId: { not: null }, mainOptionId: null, id: { notIn: ids }, channelStatus: { notIn: LIVE_OUT }, NOT: { channelCopy: { missingSince: { not: null } } } },
    orderBy: { createdAt: 'asc' },
    select: { id: true, externalId: true, variantKey: true, familyId: true },
  });
  // Las otras medidas: primero las de su familia en la app.
  const others = rows.filter((r) => refId || (r.variantKey && !keys.has(r.variantKey)));
  const refs = [...others.filter((r) => p.familyId && r.familyId === p.familyId), ...others.filter((r) => !p.familyId || r.familyId !== p.familyId)].slice(0, 3);
  if (refs.length === 0) return plain('nueva');
  if (!publisher?.variantInfo) return plain('sin leer', ['No se puede leer del canal cómo están las medidas publicadas.']);
  const references: FamilyShape['references'] = [];
  const notes: string[] = [];
  for (const r of refs) {
    const measure = measures.find((m) => m.key === r.variantKey) ?? null;
    try {
      const info = await withAccessToken(db, p.store.id, (token) => publisher.variantInfo!(token, r.externalId!));
      const attr = measureAttribute(info.attributes.filter((a) => a.id !== 'SELLER_SKU'), measure?.measure ?? measure?.label ?? null);
      references.push({ externalId: r.externalId!, measure: measure?.label ?? null, variantName: attr?.name ?? null, value: attr?.value ?? null, familyName: info.familyName, channelProductId: info.channelProductId, familyId: info.familyId });
    } catch (e) {
      if (!(e instanceof PublishError || e instanceof ConnectError || e instanceof Error)) throw e;
      notes.push(`No se pudo leer ${r.externalId} del canal: ${e.message}`);
    }
  }
  const variantName = mostCommon(references.map((r) => r.variantName));
  if (!variantName) {
    return { ...plain('sin leer', [...notes, `No se encontró la característica de la medida en ${refs.map((r) => r.externalId).join(', ')}: iría «${DEFAULT_VARIANT_NAME}» y puede quedar suelta. Revisalo antes de crear.`]), references };
  }
  const familyName = mostCommon(references.map((r) => r.familyName)) ?? title;
  const variantNames = [...new Set(references.flatMap((r) => (r.variantName ? [r.variantName] : [])))];
  if (variantNames.length > 1) notes.push(`Las medidas publicadas no usan el mismo nombre de característica (${variantNames.map((n) => `«${n}»`).join(', ')}): va «${variantName}», el de la mayoría. Las otras siguen sueltas (join_family_in_channel).`);
  const families = [...new Set(references.flatMap((r) => (r.familyName ? [r.familyName] : [])))];
  if (families.length > 1) notes.push(`Las medidas publicadas no tienen el mismo nombre de familia: va «${familyName}».`);
  if (familyName !== title) notes.push(`El nombre de familia en el canal es «${familyName}», distinto del título de la app: se usa el del canal para que quede en la misma familia.`);
  const samples = references.flatMap((r) => (r.variantName === variantName && r.value ? [r.value] : []));
  return {
    source: 'canal',
    variantName,
    familyName,
    values: Object.fromEntries(targets.flatMap((t) => (t.measure ? [[t.key, valueLike(t.measure, samples)]] : []))),
    references,
    notes,
  };
}

/** Qué está listo y qué falta para crear la publicación en el canal. Con varias medidas, una por medida. */
// recreate: la crea el flujo de recrear el producto en otra categoría (src/lib/recreate.ts), que finaliza
// las viejas al final: que estén en otra categoría solo se avisa.
export async function createChecks(db: Db, args: { accountId: string; publicationId: string; recreate?: boolean; familyRefId?: string | null; measures?: string[] | null }) {
  const minPhotos = MIN_CREATE_PHOTOS;
  const p = await load(db, args.accountId, args.publicationId);
  const channelName = getChannelAdapter(p.store.channel.kind, p.store.channel.name).name;
  const publisher = getChannelPublisher(p.store.channel.kind);
  const { byMeasure, targets: allTargets, published, unknown } = targetsOf(p, soleMeasure(p, args.recreate));
  // Con medidas pedidas, se crean solo esas: las demás quedan en la app sin publicar, para crearlas después en la misma familia.
  const targets = byMeasure ? pickMeasures(allTargets, args.measures) : allTargets;

  // Si el producto lleva stock en la app, la cantidad para empezar sale de ahí.
  const product = await db.product.findUnique({ where: { id: p.product.id }, select: SOURCE_SELECT });
  // Con unidades por venta, la cantidad es lo que alcanza el stock: cada medida con las suyas.
  const unitRows = await db.publication.findMany({ where: { id: { in: [p.id, ...allTargets.flatMap((t) => (t.id ? [t.id] : []))] } }, select: { id: true, unitsPerSale: true } });
  const unitsById = new Map(unitRows.map((r) => [r.id, r.unitsPerSale]));
  const own = unitsById.get(p.id) ?? 1;
  const source = product ? sourceOf(product, own) : null;
  const stock =
    source && product && isManaged(source)
      ? {
          quantity: available(source, null),
          quantities: Object.fromEntries(allTargets.map((t) => [t.key, available(sourceOf(product, (t.id ? unitsById.get(t.id) : null) ?? own), { sku: t.sku, measure: t.measure })])),
        }
      : null;
  // La regla de los productos nuevos: no se sube la medida que no tiene stock para una unidad de venta, ni la que no
  // tiene fotos propias. Al recrear en otra categoría no aplica: esa medida ya estaba publicada.
  const notReady = (t: Target): string[] =>
    !byMeasure || args.recreate
      ? []
      : [
          ...(stock && (stock.quantities[t.key] ?? 0) < 1 ? ['Sin stock para una unidad de venta.'] : []),
          ...(ownPhotos(t) === 0 ? [t.media.length > 0 ? 'Sin fotos propias: solo tiene la imagen con texto.' : 'Sin fotos.'] : []),
        ];
  const blocked =
    targets.length === 0
      ? p.family
        ? `Todas las medidas ya están publicadas en ${channelName}.`
        : `Ya está publicada en ${channelName}.`
      : !publisher
        ? `Todavía no se pueden crear publicaciones en ${channelName} desde la app.`
        : p.store.connection?.status !== 'ACTIVE'
          ? `La tienda no está conectada con ${channelName}: conectala en Conexión.`
          : null;

  const checks: CreateCheck[] = [];
  const title = p.title?.trim() ?? '';
  const { rules } = await loadTitleRules(db, args.accountId, p.store.channel);
  const titleCheck = title ? checkTitle(title, rules) : null;
  checks.push({
    label: 'Título',
    ok: Boolean(titleCheck && titleCheck.errors.length === 0),
    detail: !titleCheck ? 'Falta el título.' : titleCheck.errors.length > 0 ? titleCheck.errors.join(' ') : `${titleCheck.length} caracteres.`,
    blocking: true,
  });

  const catalog = await loadCatalogData(db, p.id);
  const category = catalog?.category ?? null;
  checks.push({
    label: 'Categoría',
    ok: category !== null,
    detail: category ? category.name : 'Elegila en Datos de catálogo, en el paso Información o en la página de la publicación.',
    blocking: true,
  });
  // Las compatibilidades con vehículos: si la ficha las tiene, se suben al crear. Si no las tiene y en esa categoría el
  // canal las pide (otras publicaciones de la cuenta en la categoría las llevan o el canal se las reclama), se avisa
  // antes de crear: sin vehículos, el canal la puede frenar. No impide crear.
  const fichaLines = await db.compatibility.count({ where: { productId: p.product.id } });
  if (fichaLines > 0) {
    checks.push({ label: 'Compatibilidades', ok: true, detail: `La ficha tiene ${fichaLines} ${fichaLines === 1 ? 'línea' : 'líneas'}: se suben a ${channelName} al crear.`, blocking: false });
  } else if (category) {
    const asked = await db.publicationCompatibility.count({ where: { needed: true, publication: { product: { accountId: args.accountId }, channelCopy: { is: { categoryId: category.id } } } } });
    const others = asked > 0 ? [] : await db.publicationCompatibility.findMany({ where: { publication: { product: { accountId: args.accountId }, channelCopy: { is: { categoryId: category.id } } } }, select: { vehicles: true }, take: 40 });
    const { loadedVehicleCount } = await import('@/lib/compatibility-gap');
    if (asked > 0 || others.some((o) => loadedVehicleCount(o.vehicles) > 0)) {
      checks.push({
        label: 'Compatibilidades',
        ok: false,
        detail: `La ficha no tiene compatibilidades y en la categoría ${category.name} ${channelName} las pide: ${asked > 0 ? 'se las reclama a otras publicaciones de la cuenta' : 'otras publicaciones de la cuenta las llevan'}. Cargalas en la ficha antes de crear, o el canal la puede frenar.`,
        blocking: false,
      });
    }
  }
  // La categoría que el canal ya eligió para el producto: las otras opciones y medidas activas. El canal
  // finaliza las que quedan en otra, así que se crea en esa, y con el producto en dos no se crea.
  const inChannel = catalog?.productInChannel ?? [];
  if (inChannel.length > 0) {
    const theirs = inChannel[0];
    const same = inChannel.length === 1 && category?.id === theirs.categoryId;
    checks.push({
      label: `Categoría en ${channelName}`,
      ok: same,
      detail:
        inChannel.length > 1
          ? clashText(inChannel, channelName)
          : same
            ? `La misma que las otras del producto en ${channelName} (${theirs.externalIds.join(', ')}).`
            : args.recreate
              ? `${channelName} tiene las otras del producto (${theirs.externalIds.join(', ')}) en ${categoryText(theirs)}: se crea como un producto nuevo y esas se finalizan al terminar.`
              : `${channelName} tiene las otras del producto (${theirs.externalIds.join(', ')}) en ${categoryText(theirs)}. Elegí esa en Datos de catálogo antes de crear, o recreá el producto en esta categoría con recreate_product_in_category.`,
      blocking: !args.recreate,
    });
  }
  const missing = [
    ...(catalog?.fromProduct.filter((f) => f.field.required && !f.value).map((f) => `${f.field.label} (de la ficha)`) ?? []),
    ...(catalog?.fields.filter((f) => f.required && !catalog.values[f.id] && !catalog.fromStore[f.id]).map((f) => f.label) ?? []),
  ];
  // Los que la publicación no tiene y van como en la mayoría de la tienda, por ejemplo los impuestos.
  const fromStore = (catalog?.fields ?? []).flatMap((f) => (!catalog!.values[f.id] && catalog!.fromStore[f.id] ? [`${f.label} ${catalog!.fromStore[f.id].value}`] : []));
  if (category) {
    checks.push({
      label: 'Datos obligatorios',
      ok: missing.length === 0,
      detail: [
        missing.length === 0 ? 'Están todos.' : `Faltan ${names(missing)}.`,
        ...(fromStore.length > 0 ? [`${names(fromStore)} van como en la mayoría de las publicaciones de la tienda; se cambian en Datos de catálogo.`] : []),
      ].join(' '),
      blocking: true,
    });
  }

  // El paquete más chico que el empaque que calcula el canal: lo rechaza al crear otra opción o medida.
  const pack = await packageState(db, p.id);
  if (pack.warning) checks.push({ label: 'Paquete', ok: false, detail: pack.warning, blocking: false });

  // Para crear hace falta al menos una foto en cada medida.
  // Con medidas, la imagen con texto sola no alcanza: hace falta una foto propia.
  const textOnly = (t: Target) => byMeasure && !args.recreate && t.media.length > 0 && ownPhotos(t) === 0;
  const short = targets.filter((t) => t.media.length < minPhotos || textOnly(t));
  const shortText = (t: Target) => (textOnly(t) ? `${t.label} solo tiene la imagen con texto` : t.media.length ? `${t.label} tiene ${fotos(t.media.length)}` : `${t.label} no tiene ninguna`);
  // Y no más de las que acepta la categoría en el canal: con más, el canal rechaza la creación.
  const maxPhotos = category ? await maxPicturesOf(db, { storeId: p.store.id, kind: p.store.channel.kind, categoryId: category.id }) : null;
  const over = targets.filter((t) => overPictureLimit(maxPhotos, t.media.length) !== null);
  const overText = !byMeasure
    ? `${overPictureLimit(maxPhotos, targets[0]?.media.length ?? 0)}: sacá ${fotos((targets[0]?.media.length ?? 0) - (maxPhotos ?? 0))} en Organización de multimedia.`
    : `La categoría acepta ${fotos(maxPhotos ?? 0)} y ${names(over.map((t) => `${t.label} tiene ${t.media.length}`))}: sacá las que sobran en Organización de multimedia.`;
  // Con todas las medidas ya publicadas no queda nada por crear: no hay fotos ni medidas que revisar.
  const allPublished = byMeasure && allTargets.length === 0 && published.length > 0;
  checks.push({
    label: 'Fotos',
    ok: allPublished || (targets.length > 0 && short.length === 0 && over.length === 0),
    detail: allPublished
      ? 'No queda ninguna medida por crear: las fotos de las publicadas se ven y se cambian en Organización de multimedia.'
      : over.length > 0
        ? overText
        : !byMeasure
          ? (targets[0]?.media.length ?? 0) >= minPhotos
            ? `${fotos(targets[0].media.length)}.`
            : 'Hace falta al menos una foto: elegila en Organización de multimedia.'
          : short.length > 0
            ? `Hace falta al menos una foto propia en cada medida: ${names(short.map(shortText))}. Elegilas en Organización de multimedia${targets.length > short.length ? ', o creá solo las otras medidas (medidas en create_in_channel)' : ''}.`
            : `${names(targets.map((t) => `${t.label} con ${fotos(t.media.length)}`))}.`,
    blocking: true,
  });

  const measures = measuresOf(p.product.variants);
  checks.push(
    allPublished
      ? { label: 'Medidas', ok: true, detail: `No falta crear ninguna: ${names([...new Set(published.map((x) => x.label))])} ya ${new Set(published.map((x) => x.label)).size === 1 ? 'está publicada' : 'están publicadas'}.`, blocking: true }
      : byMeasure
        ? measuresCheck(measures, targets, published, unknown)
        : { label: 'Medidas', ok: true, detail: 'Una sola.', blocking: true },
  );

  checks.push({
    label: 'Descripción',
    ok: Boolean(p.description?.trim()),
    detail: p.description?.trim() ? `${p.description.trim().length} caracteres.` : 'Sin descripción: se puede crear igual y subirla después.',
    blocking: false,
  });
  const chosen = warrantyForCreate(p.warranty, await accountWarranty(db, args.accountId), p.product.warranty);
  checks.push({
    label: 'Garantía',
    ok: chosen.warranty !== null,
    detail: chosen.warranty
      ? `${warrantyLabel(chosen.warranty)}, ${chosen.from === 'publicación' ? 'la de la publicación' : chosen.from === 'cuenta' ? 'la de la cuenta' : 'la de la ficha'}.`
      : 'Sin garantía cargada en la publicación ni en la cuenta: se crea sin garantía. Cargala en Ajustes, Garantía.',
    blocking: false,
  });

  return {
    channelName,
    blocked,
    checks,
    ready: !blocked && checks.every((c) => c.ok || !c.blocking),
    listingTypes: publisher?.listingTypes ?? [],
    // La categoría de la app, para recrear el producto en ella si el canal tiene las otras en otra.
    categoryId: category?.id ?? null,
    price: p.price === null ? null : Number(p.price),
    // Con varias medidas, la cantidad se carga en cada una; el precio es el de la familia, salvo la que tiene el suyo.
    measures: byMeasure ? targets.map((t) => ({ id: t.id, key: t.key, label: t.label, price: t.ownPrice, notReady: notReady(t) })) : [],
    // Las medidas que faltan crear y no entran en esta creación, porque no se pidieron: quedan en la app sin publicar.
    skipped: byMeasure ? allTargets.filter((t) => !targets.includes(t)).map((t) => ({ key: t.key, label: t.label, notReady: notReady(t) })) : [],
    // Las medidas de la familia que ya están publicadas.
    published,
    stock,
    // Con medidas: el nombre de la característica, el nombre de familia y el valor de cada una, como van al canal.
    familyShape: byMeasure && targets.length > 0 && publisher && p.store.connection?.status === 'ACTIVE' ? await familyShape(db, p, targets, publisher, args.familyRefId) : null,
  };
}

export type CreateInfo = Awaited<ReturnType<typeof createChecks>>;

type CreateArgs = {
  accountId: string;
  publicationId: string;
  price: number;
  // Sin medidas, la cantidad de la publicación; con medidas, la de cada una por su clave.
  quantity?: number;
  quantities?: Record<string, number>;
  listingType: string;
  userId: string | null;
  now?: Date;
  // Desde el flujo de recrear el producto en otra categoría.
  recreate?: boolean;
  // false: no sube las compatibilidades acá, porque quien llama las sube al final.
  compatibilities?: boolean;
  // La forma de cobro con que se crea, como en create_sale_option: se pone apenas se crea. Sin decirla, la del tipo.
  plan?: number;
  // La publicación de otra medida a cuya familia del canal hay que sumarla: se usan su característica y su nombre de familia.
  familyRefId?: string | null;
  // Con varias medidas: solo estas. Las demás quedan en la app sin publicar. Sin mandar, todas.
  measures?: string[] | null;
};
type Created = {
  // Las medidas que quedaron sin crear porque no se pidieron, con el motivo si no estaban listas.
  skipped: { label: string; why: string }[];
  // Los vehículos que quedaron cargados en el canal, si la ficha tiene compatibilidades.
  compatibilities?: CompatibilitiesOnCreate;
  // La primera que se creó.
  externalId: string;
  url: string | null;
  warnings: string[];
  confirmed: boolean;
  // Con medidas, cada una con su código.
  created: { label: string; externalId: string }[];
  // Con medidas: cómo se mandó y si quedó en la familia del canal de las otras. joined null: no se pudo saber.
  family: { variantName: string; familyName: string; source: FamilyShape['source']; joined: boolean | null; members: { label: string; externalId: string; channelProductId: string | null; familyId: string | null }[] } | null;
};

/**
 * Crea la publicación en el canal, o la de cada medida. Devuelve los códigos y
 * lo que quedó a medias. Si no se pudo, el intento queda en el historial con
 * el motivo.
 */
export async function createInChannel(db: Db, args: CreateArgs): Promise<Created> {
  // Antes de anotar nada: que la publicación sea de la cuenta.
  const info = await createChecks(db, args);
  try {
    return await create(db, args, info);
  } catch (e) {
    if (e instanceof CreateError || e instanceof ConnectError) {
      await db.channelSyncChange
        .create({ data: { publicationId: args.publicationId, field: 'publication', kind: 'CREATE_FAILED', message: e.message, userId: args.userId } })
        .catch((err) => console.error('No se pudo anotar el intento', err instanceof Error ? err.message : err));
    }
    throw e;
  }
}

/** La misma foto en varias medidas se manda una sola vez. */
function pictureKey(picture: ChannelPicture, origin: string | null): string {
  if (picture.kind === 'existing') return `canal:${picture.id}`;
  if (picture.kind === 'link') return `link:${picture.url}`;
  return origin ? `corregida:${origin}` : `archivo:${picture.name}:${picture.data.length}`;
}

async function create(db: Db, args: CreateArgs, info: CreateInfo): Promise<Created> {
  const now = args.now ?? new Date();
  if (info.blocked) throw new CreateError(info.blocked);
  const failing = info.checks.filter((c) => c.blocking && !c.ok);
  if (failing.length > 0) throw new CreateError(`Todavía no se puede crear: ${failing.map((c) => `${c.label}: ${c.detail}`).join(' ')}`);
  if (!(args.price > 0)) throw new CreateError('Cargá el precio.');
  const quantityOk = (n: number | undefined): n is number => n !== undefined && Number.isInteger(n) && n >= 1;
  if (info.measures.length === 0 && !quantityOk(args.quantity)) throw new CreateError('La cantidad tiene que ser 1 o más.');
  const short = info.measures.filter((m) => !quantityOk(args.quantities?.[m.key])).map((m) => m.label);
  if (short.length > 0) throw new CreateError(`La cantidad de ${names(short)} tiene que ser 1 o más.`);
  if (!info.listingTypes.some((t) => t.value === args.listingType)) throw new CreateError('Elegí el tipo de publicación.');

  let p = await load(db, args.accountId, args.publicationId);
  // Las medidas que todavía no tienen su publicación en la app se arman ahora, en su familia.
  if (targetsOf(p, soleMeasure(p, args.recreate)).targets.some((t) => t.id === null)) {
    await db.$transaction((tx) => familyByMeasure(tx, { publicationId: p.id, userId: args.userId, now }));
    // Los datos de catálogo que estaban guardados por medida pasan a la publicación de cada medida, antes de crearla en el canal.
    await applyPendingCatalog(db, p.product.id);
    p = await load(db, args.accountId, args.publicationId);
  }
  const found = targetsOf(p, soleMeasure(p, args.recreate));
  const byMeasure = found.byMeasure;
  const targets = byMeasure ? pickMeasures(found.targets, args.measures) : found.targets;
  if (targets.some((t) => t.id === null) || (byMeasure && targets.some((t) => !info.measures.some((m) => m.key === t.key)))) {
    throw new CreateError('Las medidas cambiaron mientras tanto. Recargá la página.');
  }
  const publisher = getChannelPublisher(p.store.channel.kind)!;
  const catalog = (await loadCatalogData(db, p.id))!;
  const category = catalog.category!;

  // Los datos de catálogo de la categoría y los que salen de la ficha, con el código de cada campo.
  // Lo que la publicación no tiene y suele ser igual en toda la tienda va como en la mayoría, y queda en la publicación.
  const fromStore = Object.fromEntries(catalog.fields.flatMap((f) => (!catalog.values[f.id] && catalog.fromStore[f.id] ? [[f.id, catalog.fromStore[f.id].value]] : [])));
  const values: Record<string, string> = { ...catalog.values, ...fromStore };
  const attributes: ChannelAttributeUpdate[] = [
    ...catalog.fromProduct.filter((f) => f.value).map((f) => ({ id: f.field.id, value: f.value!, multiple: false })),
    ...catalog.fields.filter((f) => values[f.id]).map((f) => ({ id: f.id, value: values[f.id], multiple: Boolean(f.multiple) })),
  ];
  const ownAttributes = Object.keys(fromStore).length > 0 ? mergeCatalogAttributes(parseNameValueList(p.attributes), catalog.fields, fromStore) : null;
  const app = faceValues(ownAttributes ? { ...p, attributes: ownAttributes } : p);
  const known = new Set(catalog.fields.map((f) => normalizeText(f.label)));
  const left = app.attributes.filter((a) => !known.has(normalizeText(a.name))).map((a) => `«${a.name}»`);
  const warnings: string[] = left.length > 0 ? [`No se mandaron ${names(left)}: no son campos de la categoría.`] : [];

  // Las fotos de todas en una sola lista, y las de cada una por su lugar en la lista.
  const pictures: ChannelPicture[] = [];
  const origins: (string | null)[] = [];
  const texts: (string | null)[] = [];
  const at = new Map<string, number>();
  const own: number[][] = [];
  for (const t of targets) {
    const sent = await picturesFor(db, p.product.id, t.media, null, byMeasure ? t.key : p.variantKey);
    if (sent.problems.length > 0 || sent.pictures.length === 0) {
      throw new CreateError(sent.problems.join(' ') || `Elegí las fotos${byMeasure ? ` de ${t.label}` : ''} en Organización de multimedia.`);
    }
    own.push(
      sent.pictures.map((picture, i) => {
        const key = pictureKey(picture, sent.origins[i]);
        if (!at.has(key)) {
          at.set(key, pictures.length);
          pictures.push(picture);
          origins.push(sent.origins[i]);
          texts.push(sent.texts[i]);
        }
        return at.get(key)!;
      }),
    );
  }
  const priceOf = (t: Target) => t.ownPrice ?? args.price;
  // Los datos de catálogo de cada medida: los que cambian con ella, como el diámetro, van con el suyo.
  const memberRows = await db.publication.findMany({ where: { id: { in: targets.map((t) => t.id!) } }, select: { id: true, attributes: true } });
  const memberValues = new Map(memberRows.map((r) => [r.id, readCatalogValues(catalog.fields, parseNameValueList(r.attributes))]));
  const ownOf = (t: Target) => {
    const mine = memberValues.get(t.id!) ?? {};
    return catalog.fields.filter((f) => mine[f.id] && mine[f.id] !== values[f.id]).map((f) => ({ id: f.id, value: mine[f.id], multiple: Boolean(f.multiple), label: f.label }));
  };
  const sentFor = (t: Target) => {
    const own = ownOf(t);
    return catalog.fields.flatMap((f) => {
      const v = own.find((o) => o.id === f.id)?.value ?? values[f.id];
      return v ? [{ name: f.label, value: v }] : [];
    });
  };

  // La de la publicación, la de la cuenta o la de la ficha.
  const { warranty } = warrantyForCreate(p.warranty, await accountWarranty(db, args.accountId), p.product.warranty);
  // En una familia que ya tiene medidas publicadas: el mismo nombre de característica, de familia y formato de valor.
  const shape = byMeasure ? await familyShape(db, p, targets, publisher, args.familyRefId) : null;
  if (shape) warnings.push(...shape.notes);
  let created;
  try {
    created = await withAccessToken(db, p.store.id, (token) =>
      publisher.create(token, {
        ...(shape ? { familyName: shape.familyName, variantName: shape.variantName } : {}),
        title: p.title!.trim(),
        categoryId: category.id,
        currency: p.currency,
        listingType: args.listingType,
        description: p.description?.trim() || null,
        attributes,
        pictures,
        warranty,
        members: targets.map((t, i) => ({
          sku: t.sku,
          measure: t.measure,
          variantValue: shape?.values[t.key] ?? null,
          price: priceOf(t),
          quantity: byMeasure ? args.quantities![t.key] : args.quantity!,
          pictures: own[i],
          ...(ownOf(t).length > 0 ? { attributes: ownOf(t).map(({ id, value, multiple }) => ({ id, value, multiple })) } : {}),
        })),
      }),
    );
  } catch (e) {
    if (e instanceof PublishError) throw new CreateError(e.message);
    throw e;
  }
  warnings.push(...created.warnings);
  const descriptionSent = Boolean(app.description?.trim()) && created.warnings.length === 0;
  const sentAttributes = catalog.fields.filter((f) => values[f.id]).map((f) => ({ name: f.label, value: values[f.id] }));
  const done = targets.flatMap((t, i) => (created.members[i] ? [{ t, i, c: created.members[i]! }] : []));
  if (done.length === 0) throw new CreateError(warnings.join(' ') || `${info.channelName} no creó ninguna.`);

  await db.$transaction(async (tx) => {
    // El precio de la familia queda en las que no tienen el suyo, y los datos que se tomaron de la tienda, en todas.
    await tx.publication.updateMany({ where: { id: { in: targets.filter((t) => t.ownPrice === null).map((t) => t.id!) } }, data: { price: args.price } });
    if (ownAttributes) await writeToFamily(tx, p.id, { attributes: ownAttributes });
    for (const { t, i, c } of done) {
      // La cara del canal, con lo que se mandó: la lectura de confirmación trae lo que guardó el canal.
      const ids = c.pictureIds && c.pictureIds.length === own[i].length ? c.pictureIds : [];
      const channelPrints = {
        ...fingerprintsOf({ ...app, description: descriptionSent ? app.description : null, attributes: sentFor(t), photos: null }),
        photos: fingerprint('photos', channelPhotos(ids.map(() => ''), ids, [])),
        price: fingerprint('price', priceText(priceOf(t))),
        // Las cuotas y el descuento salen de la lectura de confirmación: si la app tiene otros, quedan para subir.
        installments: fingerprint('installments', null),
        discount: fingerprint('discount', null),
        // La cantidad también: hasta leerla, la app sigue a la del canal.
        quantity: fingerprint('quantity', []),
        // La garantía que se mandó; sin mandar, vacía, y la que tenga la app queda para subir.
        warranty: warranty ? fingerprint('warranty', warranty) : '',
      };
      await tx.publication.update({
        where: { id: t.id! },
        // Sin pedir forma de cobro, la que tenía guardada la app no vale para el precio con que se creó: sigue a la del canal.
        data: { externalId: c.externalId, url: c.url, channelStatus: 'ACTIVE', price: priceOf(t), media: Prisma.DbNull, ...(args.plan === undefined ? { installments: null } : {}) },
      });
      const copy = {
        readAt: now,
        title: app.title,
        description: descriptionSent ? app.description : null,
        attributes: sentFor(t),
        price: priceOf(t),
        status: 'ACTIVE' as const,
        url: c.url,
        photos: ids.map(() => ''),
        photoIds: ids,
        variations: [],
        photoOrigins: Object.fromEntries(ids.flatMap((id, k) => (origins[own[i][k]] ? [[id, origins[own[i][k]]]] : []))),
        categoryId: category.id,
        attributeIds: Object.fromEntries(catalog.fields.map((f) => [normalizeText(f.label), { id: f.id, multiple: Boolean(f.multiple) }])),
        warranty: warranty ?? Prisma.DbNull,
        fingerprints: channelPrints,
        agreed: channelPrints,
      };
      await tx.channelCopy.upsert({ where: { publicationId: t.id! }, create: { publicationId: t.id!, ...copy }, update: copy });
      // El código de cada imagen con texto en esta publicación.
      if (ids.length > 0) await saveSentTextCodes(tx, t.id!, sentTextCodes(own[i].map((k) => texts[k]), ids), now);
      await tx.channelSyncChange.create({
        data: { publicationId: t.id!, field: 'publication', kind: 'CREATED', after: { externalId: c.externalId }, userId: args.userId },
      });
      await tx.channelApplication.create({
        data: {
          publicationId: t.id!,
          method: 'API',
          appliedAt: now,
          fields: ['title', ...(descriptionSent ? ['description'] : []), 'attributes', 'photos', 'price'],
          createdById: args.userId,
        },
      });
    }
    // Las que no se crearon quedan sin publicar, con el motivo en su historial.
    for (const t of targets.filter((_, i) => !created.members[i])) {
      await tx.channelSyncChange.create({
        data: { publicationId: t.id!, field: 'publication', kind: 'CREATE_FAILED', message: `${t.label} no se creó.`, userId: args.userId },
      });
    }
  });

  // La forma de cobro pedida, como en create_sale_option: el tipo solo no alcanza para saber cuántas cuotas lleva.
  if (args.plan !== undefined) {
    for (const { t, c } of done) {
      try {
        await withAccessToken(db, p.store.id, (token) => publisher.setInstallments(token, c.externalId, args.plan!));
        await db.publication.update({ where: { id: t.id! }, data: { installments: args.plan } });
      } catch (e) {
        if (!(e instanceof PublishError)) throw e;
        warnings.push(`${t.label || 'La publicación'} se creó, pero no tomó ${planLabel(args.plan).toLowerCase()}: ${e.message}`);
      }
    }
  }

  let confirmed = true;
  for (const { t } of done) {
    try {
      const taken = await readOne(db, { accountId: args.accountId, publicationId: t.id! });
      if (taken === null) confirmed = false;
      // Hay canales que arman su propio título: la app se queda con ese.
      if (taken?.includes('title')) {
        const now = await db.publication.findUnique({ where: { id: t.id! }, select: { title: true } });
        warnings.push(`${info.channelName} armó su propio título: «${now?.title ?? ''}». Quedó así en la app.`);
      }
    } catch (e) {
      confirmed = false;
      console.error('No se pudo leer la publicación recién creada', e instanceof Error ? e.message : e);
    }
  }
  // La familia toma el código que le dio el canal, si lo leyó.
  if (p.familyId) await fillFamilyCode(db, p.familyId).catch((e) => console.error('No se pudo guardar el código de la familia', e instanceof Error ? e.message : e));
  // Con lo recién creado: si quedó en la misma familia del canal que las otras medidas.
  let family: Created['family'] = null;
  if (shape) {
    const members: NonNullable<Created['family']>['members'] = [];
    for (const { t, c } of done) {
      const info = publisher.variantInfo ? await withAccessToken(db, p.store.id, (token) => publisher.variantInfo!(token, c.externalId)).catch(() => null) : null;
      members.push({ label: t.label, externalId: c.externalId, channelProductId: info?.channelProductId ?? null, familyId: info?.familyId ?? null });
    }
    const wanted = mostCommon(shape.references.map((r) => r.familyId));
    const joined = shape.references.length === 0 ? null : !wanted || members.some((m) => !m.familyId) ? null : members.every((m) => m.familyId === wanted);
    family = { variantName: shape.variantName, familyName: shape.familyName, source: shape.source, joined, members };
    const refs = shape.references.map((r) => `${r.externalId}${r.measure ? ` (${r.measure})` : ''}`).join(', ');
    if (joined === false) {
      warnings.push(`${names(members.filter((m) => m.familyId !== wanted).map((m) => `${m.label} (${m.externalId})`))} no quedó en la misma familia de ${info.channelName} que ${refs}: allá va a aparecer suelta, sin selector de medida. Se mandó «${shape.variantName}» con nombre de familia «${shape.familyName}».`);
    } else if (joined === null && shape.references.length > 0) {
      warnings.push(`No se pudo confirmar en ${info.channelName} si quedó en la misma familia que ${refs}: revisá que la página muestre el selector de medida.`);
    }
  }
  // Con la ficha con compatibilidades, se suben en la misma operación: una publicación sin vehículos la frena el canal.
  const compatibilities = args.compatibilities === false ? undefined : await loadCompatibilitiesOnCreate(db, { accountId: args.accountId, publicationIds: done.map(({ t }) => t.id!) });
  if (compatibilities && compatibilities.fichaLines > 0 && !compatibilities.done) warnings.push(compatibilities.note);
  const first = done[0].c;
  return {
    family,
    skipped: info.skipped.map((m) => ({ label: m.label, why: m.notReady.join(' ') || 'No se pidió crearla.' })),
    ...(compatibilities && compatibilities.fichaLines > 0 ? { compatibilities } : {}),
    externalId: first.externalId,
    url: first.url,
    warnings: [...new Set(warnings)],
    confirmed,
    created: byMeasure ? done.map(({ t, c }) => ({ label: t.label, externalId: c.externalId })) : [],
  };
}
