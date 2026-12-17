import { OLD_LABEL, oldTextsOf } from '@/lib/text-images/old-versions';
import { conflictNotes, sharedTexts } from '@/lib/text-images/sharing';
import { familyMemberIds } from '@/domain/family-members';
import type { PrismaClient } from '@/generated/prisma/client';
import { Prisma } from '@/generated/prisma/client';
import { getChannelAdapter } from '@/channels';
import type { ChannelPicture, ChannelPictureLayout } from '@/channels/publish';
import {
  arrangedMedia,
  asIsProblem,
  photoSizeProblem,
  placeFixedPhotos,
  protocolUse,
  type PhotoSize,
  channelPhotos,
  cleanMedia,
  parseMedia,
  parseVariations,
  parseVideoVariants,
  photoKey,
  photoVariants,
  variantKey,
  variantPhotos,
  withMarks,
  type PhotoRef,
  type VariantLike,
} from '@/domain/media';
import { LAST_PHOTO_STEP } from '@/domain/photo-steps';
import { copyChannelProduct, copySkus } from '@/domain/stock';
import { checkClip } from '@/domain/videos';
import { inProtocolOrder, type ProtocolPlace, type PublicationMeasures } from '@/domain/shoot';
import { BY_BROWSER, setClips } from '@/lib/videos';
import { photoFileHref } from '@/lib/photo-rules';
import { readStored } from '@/lib/stored-files';
import { markState } from '@/domain/photo-measures';
import { channelTextMarks, channelTextNote } from '@/lib/text-images/channel-codes';
import { textImageHref, textImagePng } from '@/lib/text-images/files';

// Las fotos de una publicación: de dónde se pueden tomar (las que ya están en
// el canal, las del paso Fotos, corregidas o tal cual, y las del producto) y cuáles
// quedaron elegidas, en orden. Si el producto tiene varias medidas, también de
// cuáles es cada foto y cada video. Recibe la base por parámetro para poder probarlo.

type Db = PrismaClient | Prisma.TransactionClient;

export class MediaError extends Error {}

export type MediaItem = {
  ref: PhotoRef;
  key: string;
  // Cómo se ve: el link de la foto, o la vista liviana de la corregida.
  thumb: string | null;
  // La foto más grande, para la lupa. Sin esto, la misma de la vista.
  zoom?: string | null;
  label: string;
  note: string | null;
  // Por qué no se puede elegir para este canal, por ejemplo un original que no acepta tal cual.
  blocked?: string;
  // Una foto del canal que es una versión anterior de una imagen con texto o de una tabla del Drive.
  old?: 'imagen con texto vieja' | 'tabla vieja';
  // En una familia: en qué medidas está hoy esta foto en el canal, por su nombre.
  inChannelOf?: string[];
  // Las fotos del paso Fotos que se sacaron en Registro de productos: el paso del protocolo y la medida.
  shot?: {
    step: string | null;
    // El protocolo y el lugar de su paso en Organización de multimedia, desde 1.
    protocol?: string | null;
    stepPlace?: number | null;
    measure: string | null;
    // Cómo se dice su medida: "STD", o la de antes si ya no está en la ficha.
    measureLabel?: string | null;
    // Su medida ya no está en la ficha: hay que elegirle una.
    unknownMeasure?: boolean;
  };
};

/** Una medida de la ficha, como se marca en las fotos. */
export type Measure = { key: string; label: string; sku: string | null; measure: string | null };

/** Las medidas de la ficha que se pueden marcar: las que tienen SKU o medida, sin repetir. */
export function measuresOf(variants: VariantLike[]): Measure[] {
  const out: Measure[] = [];
  for (const v of variants) {
    const key = variantKey(v);
    if (!key || out.some((m) => m.key === key)) continue;
    out.push({ key, label: v.measure?.trim() || v.sku!.trim(), sku: v.sku?.trim() || null, measure: v.measure?.trim() || null });
  }
  return out;
}

/** Las marcas que valen: de medidas de la ficha y, si están todas, ninguna, porque es de todas. */
export function knownVariants(keys: string[], measures: Measure[]): string[] {
  if (measures.length < 2) return [];
  const known = keys.filter((k) => measures.some((m) => m.key === k));
  return new Set(known).size >= measures.length ? [] : known;
}

/** La foto con las marcas que valen: medidas y orden de medidas de la ficha. */
export function knownMarks<T extends PhotoRef>(ref: T, measures: Measure[]): T {
  const positions =
    measures.length >= 2 ? Object.fromEntries(Object.entries(ref.positions ?? {}).filter(([k]) => measures.some((m) => m.key === k))) : {};
  return withMarks(ref, { ...ref, variants: knownVariants(photoVariants(ref), measures), positions });
}

/**
 * La medida que vende una publicación que en el canal no tiene medidas, de un
 * producto que sí las tiene: cuando cada medida se publica aparte. La elegida
 * en la publicación (variantKey) y, si no hay, la de su SKU en el canal. Null
 * si no es el caso.
 */
export function soleMeasureOf(measures: Measure[], copy: { variations: unknown; details: unknown } | null, chosen?: string | null): Measure | null {
  if (chosen && measures.length >= 2) return measures.find((m) => m.key === chosen) ?? null;
  if (!copy || measures.length < 2 || parseVariations(copy.variations).length > 0) return null;
  const skus = new Set(copySkus(copy.details).map((s) => s.trim().toUpperCase()));
  const found = measures.filter((m) => m.sku && skus.has(m.sku.toUpperCase()));
  return found.length === 1 ? found[0] : null;
}

/**
 * La medida de una publicación, por su clave: la elegida en la publicación o, si no hay, la que dice su SKU en el
 * canal. Así una publicación importada que nadie tocó igual sabe de qué medida es. Null si no se sabe.
 */
export function measureKeyOf(variants: VariantLike[], copy: { variations: unknown; details: unknown } | null, chosen?: string | null): string | null {
  return soleMeasureOf(measuresOf(variants), copy, chosen)?.key ?? null;
}

/** Las fotos de una publicación que vende una sola medida: las de esa medida, en su orden, sin marcas. */
export function soleMeasurePhotos<T extends PhotoRef>(refs: T[], measures: Measure[], sole: Measure): T[] {
  return variantPhotos(
    refs.map((r) => knownMarks(r, measures)),
    sole.key,
  ).map((r) => withMarks(r, { ...r, variants: [], positions: {} }));
}

/**
 * Las otras publicaciones de la tienda que comparten las fotos con esta en el
 * canal: las del mismo producto del canal. Si de alguna de las dos todavía no
 * se sabe cuál es, las del mismo producto que venden la misma medida sola.
 */
export async function photoSiblings(
  db: Db,
  p: { id: string; productId: string; storeId: string; variantKey?: string | null; copy: { variations: unknown; details: unknown } | null },
): Promise<{ id: string; externalId: string }[]> {
  const channelProduct = p.copy ? copyChannelProduct(p.copy.details) : null;
  const measures = measuresOf(
    await db.productVariant.findMany({ where: { productId: p.productId }, orderBy: { position: 'asc' }, select: { sku: true, measure: true } }),
  );
  const sole = soleMeasureOf(measures, p.copy, p.variantKey);
  if (!channelProduct && !sole) return [];
  const rows = await db.publication.findMany({
    where: {
      storeId: p.storeId,
      id: { not: p.id },
      externalId: { not: null },
      OR: [
        ...(channelProduct ? [{ channelCopy: { details: { path: ['channelProductId'], equals: channelProduct } } }] : []),
        ...(sole ? [{ productId: p.productId }] : []),
      ],
    },
    orderBy: { externalId: 'asc' },
    select: { id: true, externalId: true, productId: true, variantKey: true, channelCopy: { select: { variations: true, details: true } } },
  });
  return rows
    .filter((r) => {
      const theirs = r.channelCopy ? copyChannelProduct(r.channelCopy.details) : null;
      if (channelProduct && theirs) return theirs === channelProduct;
      // La otra es de un producto del canal conocido y esta todavía no: no se sabe si son el mismo, y no se asume.
      // Por ejemplo, una medida nueva sin publicar y la vieja de la misma medida.
      if (theirs && !channelProduct) return false;
      return sole !== null && r.productId === p.productId && soleMeasureOf(measures, r.channelCopy, r.variantKey)?.key === sole.key;
    })
    .map((r) => ({ id: r.id, externalId: r.externalId! }));
}

/** Cuántas fotos ve el comprador en cada medida, con las marcas que valen. */
export function photosPerMeasure(refs: PhotoRef[], measures: Measure[]): { measure: Measure; count: number }[] {
  const marked = refs.map((ref) => knownMarks(ref, measures));
  return measures.map((measure) => ({ measure, count: variantPhotos(marked, measure.key).length }));
}

const viewUrl = (runId: string) => `/api/imagenes/ver?tipo=vista&paso=${encodeURIComponent(runId)}`;

/**
 * Las fotos del paso Fotos que se pueden usar: las corregidas, con su JPG
 * final aprobado, y las que se usan tal cual, con su original sin tocar.
 */
export type FinishedEdit = {
  id: string;
  asIs: boolean;
  // Copiada de otro producto: de cuál, y si allá es una corregida o una que se usa tal cual. Acá entra como
  // archivo terminado, sin volver a pasar por la corrección.
  copied: { product: string | null; corrected: boolean } | null;
  file: { url: string; type: string; name: string; size: number | null };
  // El tamaño del original, si la Mac lo midió. La edición no lo agranda.
  size: PhotoSize | null;
  thumb: string | null;
  // La foto en su tamaño más grande que el navegador puede mostrar, para la lupa.
  zoom: string;
  // Si se sacó en Registro de productos: el paso, su lugar en multimedia y la medida.
  step: { title: string; protocolName: string; place: NonNullable<ProtocolPlace> } | null;
  measure: string | null;
  measureLabel: string | null;
};

// Los originales que el navegador muestra; los demás, como las HEIC, se ven por la vista que armó la Mac.
const SHOWABLE = ['image/jpeg', 'image/png', 'image/webp'];

export async function finishedEdits(db: Db, productId: string): Promise<FinishedEdit[]> {
  const edits = await db.photoEdit.findMany({
    where: { productId, archivedAt: null },
    orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    select: {
      id: true,
      originalName: true,
      originalUrl: true,
      originalType: true,
      originalSize: true,
      width: true,
      height: true,
      previewUrl: true,
      asIs: true,
      copiedFromId: true,
      copiedFromFile: true,
      variantKey: true,
      variantLabel: true,
      shootStep: { select: { title: true, mediaPosition: true, protocol: { select: { position: true, name: true } } } },
      runs: {
        where: { step: LAST_PHOTO_STEP, status: 'APPROVED', jpgUrl: { not: null } },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { id: true, jpgUrl: true, previewUrl: true },
      },
    },
  });
  const sourceIds = [...new Set(edits.flatMap((e) => (e.copiedFromId ? [e.copiedFromId] : [])))];
  const sources = new Map(
    (sourceIds.length > 0 ? await db.photoEdit.findMany({ where: { id: { in: sourceIds } }, select: { id: true, asIs: true, originalUrl: true, product: { select: { name: true } } } }) : []).map((s) => [s.id, s]),
  );
  return edits.flatMap((e): FinishedEdit[] => {
    const source = e.copiedFromId ? sources.get(e.copiedFromId) : undefined;
    // Es una corregida si el archivo que se copió no era el original de la otra.
    const copied = e.copiedFromId ? { product: source?.product.name ?? null, corrected: source ? (e.copiedFromFile ? e.copiedFromFile !== source.originalUrl : !source.asIs) : true } : null;
    const shot = {
      copied,
      step: e.shootStep
        ? { title: e.shootStep.title, protocolName: e.shootStep.protocol.name, place: { protocol: e.shootStep.protocol.position, step: e.shootStep.mediaPosition } }
        : null,
      measure: e.variantKey,
      measureLabel: e.variantLabel,
    };
    if (e.asIs) {
      return [
        {
          id: e.id,
          asIs: true,
          // Va el mismo archivo que se subió, con su nombre.
          file: { url: e.originalUrl, type: e.originalType, name: e.originalName, size: e.originalSize },
          size: e.width && e.height ? { width: e.width, height: e.height } : null,
          thumb: photoFileHref(e.previewUrl ? 'antes' : 'original', { foto: e.id }),
          zoom: photoFileHref(SHOWABLE.includes(e.originalType) || !e.previewUrl ? 'original' : 'antes', { foto: e.id }),
          ...shot,
        },
      ];
    }
    const run = e.runs[0];
    if (!run?.jpgUrl) return [];
    return [
      {
        id: e.id,
        asIs: false,
        // Del Drive: si se retocó a mano desde la Mac, va la versión retocada.
        file: { url: run.jpgUrl, type: 'image/jpeg', name: `${e.originalName.replace(/\.[^.]+$/, '')}.jpg`, size: null },
        size: e.width && e.height ? { width: e.width, height: e.height } : null,
        thumb: run.previewUrl ? viewUrl(run.id) : null,
        zoom: photoFileHref('jpg', { paso: run.id }),
        ...shot,
      },
    ];
  });
}

/** El paso y la medida de una foto de Registro de productos, con su medida dicha y si ya no está en la ficha. */
function shotOf(e: Pick<FinishedEdit, 'step' | 'measure' | 'measureLabel'>, measures: Measure[]): NonNullable<MediaItem['shot']> {
  const state = measures.length >= 2 ? markState(e.measure, e.measureLabel, measures) : ({ kind: 'all' } as const);
  return {
    step: e.step?.title ?? null,
    protocol: e.step?.protocolName ?? null,
    stepPlace: e.step ? e.step.place.step + 1 : null,
    measure: e.measure,
    measureLabel: state.kind === 'all' ? null : state.label,
    unknownMeasure: state.kind === 'unknown',
  };
}

/** Cómo se nombra una foto del paso Fotos en la lista. */
const editLabel = (e: { asIs: boolean; copied?: FinishedEdit['copied'] }, n: number) =>
  e.copied ? `${e.copied.corrected ? `Corregida ${n}` : `Original ${n}, sin editar`}${e.copied.product ? `, de ${e.copied.product}` : ', de otro producto'}` : e.asIs ? `Original ${n}, sin editar` : `Corregida ${n}`;

/** Las fotos del canal de las otras medidas de la familia de una publicación: código de la foto → código de la publicación. */
async function familyChannelPhotos(db: Db, publicationId: string): Promise<Map<string, string>> {
  const ids = (await familyMemberIds(db, publicationId)).filter((id) => id !== publicationId);
  if (ids.length === 0) return new Map();
  const rows = await db.publication.findMany({ where: { id: { in: ids }, externalId: { not: null } }, select: { externalId: true, channelCopy: { select: { photoIds: true, missingSince: true } } } });
  const out = new Map<string, string>();
  for (const r of rows) {
    if (!r.channelCopy || r.channelCopy.missingSince) continue;
    for (const id of Array.isArray(r.channelCopy.photoIds) ? r.channelCopy.photoIds : []) if (typeof id === 'string' && !out.has(id)) out.set(id, r.externalId!);
  }
  return out;
}

/** De qué foto corregida salió cada foto que la app subió al canal, por su código allá. */
export function photoOriginsOf(raw: unknown): Record<string, string> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter((e): e is [string, string] => typeof e[1] === 'string'));
}

/** Las fotos del paso Fotos que ya pueden ir a una publicación: las corregidas aprobadas y las que se usan tal cual. */
export async function readyPhotoIds(db: Db, productId: string): Promise<Set<string>> {
  return new Set((await finishedEdits(db, productId)).map((e) => e.id));
}

/**
 * Las publicaciones del producto, con sus fotos elegidas (o null si siguen a
 * las del canal), las del canal, y cómo ve las medidas cada una: las que se
 * pueden marcar y la que vende sola, igual que en Organización de multimedia.
 */
export async function productPublicationsMedia(db: Db, productId: string) {
  const [variants, pubs] = await Promise.all([
    db.productVariant.findMany({ where: { productId }, orderBy: { position: 'asc' }, select: { sku: true, measure: true } }),
    db.publication.findMany({
      where: { productId },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        videoVariants: true,
        variantKey: true,
        channelCopy: { select: { photos: true, photoIds: true, variations: true, details: true, missingSince: true } },
      },
    }),
  ]);
  const allMeasures = measuresOf(variants);
  return pubs.map((p) => {
    const copy = p.channelCopy && !p.channelCopy.missingSince ? p.channelCopy : null;
    const sole = soleMeasureOf(allMeasures, copy, p.variantKey);
    const measures: PublicationMeasures = { measures: sole || allMeasures.length < 2 ? [] : allMeasures.map((m) => m.key), sole: sole?.key ?? null };
    return {
      id: p.id,
      videoVariants: parseVideoVariants(p.videoVariants),
      channelRefs: channelPhotos(copy?.photos, copy?.photoIds, copy?.variations),
      measures,
    };
  });
}

export async function loadMediaSources(db: Db, accountId: string, publicationId: string) {
  const p = await db.publication.findFirst({
    where: { id: publicationId, product: { accountId } },
    select: {
      id: true,
      productId: true,
      externalId: true,
      media: true,
      videoVariants: true,
      variantKey: true,
      store: { select: { id: true, channel: { select: { kind: true, name: true } } } },
      product: {
        select: {
          assets: { where: { kind: 'PHOTO' }, orderBy: { position: 'asc' }, select: { url: true } },
          variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } },
          videos: {
            where: { goneAt: null },
            orderBy: [{ driveCreatedAt: 'asc' }, { createdAt: 'asc' }],
            select: { id: true, name: true, mimeType: true, size: true, width: true, height: true, durationMs: true, measuredBy: true },
          },
        },
      },
      clips: { orderBy: [{ position: 'asc' }, { chosenAt: 'asc' }], select: { videoId: true } },
      channelCopy: { select: { photos: true, photoIds: true, photoOrigins: true, photoFound: true, oldTexts: true, variations: true, details: true, missingSince: true } },
    },
  });
  if (!p) throw new MediaError('La publicación no está en la cuenta.');
  const adapter = getChannelAdapter(p.store.channel.kind, p.store.channel.name);
  const channelName = adapter.name;
  const copy = p.channelCopy && !p.channelCopy.missingSince ? p.channelCopy : null;
  const allMeasures = measuresOf(p.product.variants);
  // Si vende una sola medida, todas las fotos van a ella: no hay medidas para marcar.
  const sole = soleMeasureOf(allMeasures, copy, p.variantKey);
  const measures = sole ? [] : allMeasures;
  const marks = (keys: string[]) => knownVariants(keys, measures);
  const origins = photoOriginsOf(copy?.photoOrigins);
  // Las que no subió la app: las reconoció comparando las fotos del canal con las corregidas.
  const recognized = new Set(Array.isArray(copy?.photoFound) ? copy.photoFound.filter((x): x is string => typeof x === 'string') : []);
  const edits = await finishedEdits(db, p.productId);
  const editName = new Map(edits.map((e, i) => [e.id, editLabel(e, i + 1)]));

  const channelRefs = channelPhotos(copy?.photos, copy?.photoIds, copy?.variations);
  const oldTexts = oldTextsOf(copy?.oldTexts);
  // Cuál de las del canal es cada imagen con texto, por el código que le dio el canal.
  const textMarks = await channelTextMarks(db, { productId: p.productId, photoIds: channelRefs.flatMap((r) => (r.kind === 'channel' ? [r.id] : [])) });
  const channel: MediaItem[] = channelRefs.map((ref, i) => {
    const id = ref.kind === 'channel' ? ref.id : '';
    const from = origins[id];
    const text = textMarks.get(id);
    // Una versión anterior de una imagen con texto o de una tabla, reconocida comparando con las del Drive.
    const old = !text && oldTexts[id] ? OLD_LABEL[oldTexts[id]] : undefined;
    return {
      ref,
      key: photoKey(ref),
      thumb: ref.kind === 'channel' ? ref.url || null : null,
      label: `En ${channelName}, foto ${i + 1}`,
      ...(old ? { old } : {}),
      note: text
        ? channelTextNote(text)
        : old
          ? `Es una ${old}: una versión anterior, reconocida comparando con las del Drive. Al ordenar como el protocolo se saca`
          : from && editName.has(from)
          ? `Es ${editName.get(from)!.startsWith('Original') ? 'el' : 'la'} ${editName.get(from)!.toLowerCase()}${recognized.has(id) ? ' (reconocida comparando las fotos)' : ''}`
          : null,
    };
  });
  const textInChannel = new Map([...textMarks.values()].map((m) => [m.textImageId, channelRefs.findIndex((r) => r.kind === 'channel' && r.id === m.photoId) + 1]));
  const inChannel = new Set(channel.map((c) => (c.ref.kind === 'channel' ? origins[c.ref.id] : undefined)).filter(Boolean));
  const placed = edits.map((e, i): MediaItem & { place: ProtocolPlace } => {
    // La que se usa tal cual tiene que poder ir al canal como está.
    // La que se usa tal cual tiene que poder ir al canal como está; una corregida de un original chico sale chica.
    const blocked =
      e.asIs && e.file.size !== null
        ? asIsProblem({ type: e.file.type, size: e.file.size, ...e.size }, adapter.photos, channelName)
        : photoSizeProblem(e.size, adapter.photos, channelName);
    return {
      ref: { kind: 'edit', editId: e.id },
      key: photoKey({ kind: 'edit', editId: e.id }),
      thumb: e.thumb,
      zoom: e.zoom,
      label: editLabel(e, i + 1),
      note: blocked ?? (inChannel.has(e.id) ? `Ya está en ${channelName}` : null),
      ...(blocked ? { blocked } : {}),
      ...(e.step || e.measure ? { shot: shotOf(e, allMeasures) } : {}),
      place: e.step?.place ?? null,
    };
  });
  const channelUrls = new Set(channel.map((c) => c.thumb));
  const assets: MediaItem[] = p.product.assets
    .filter((a) => !channelUrls.has(a.url) && /^https?:\/\//.test(a.url))
    .map((a, i) => ({ ref: { kind: 'asset', url: a.url }, key: photoKey({ kind: 'asset', url: a.url }), thumb: a.url, label: `Del producto ${i + 1}`, note: null }));

  // En el orden de su protocolo, como van a quedar en la publicación.
  const corrected: MediaItem[] = inProtocolOrder(placed, (m) => m.place).map((m) => {
    const out: MediaItem & { place?: ProtocolPlace } = { ...m };
    delete out.place;
    return out;
  });
  // Los PNG del paso Imágenes con texto que ya se generaron, con su lugar fijo si tienen.
  // Las suyas y las de su medida: la principal y sus formas de cobro comparten la imagen con texto.
  const shared = (await sharedTexts(db, [p.id])).get(p.id) ?? { pieces: [], conflicts: [], group: [p.id] };
  const pieces = shared.pieces.map((t) => t.textImage).sort((a, b) => Number(a.fromDrive) - Number(b.fromDrive) || a.slot - b.slot);
  const textPlaces = pieces.flatMap((ti) => (ti.pngRef && ti.pngAt && ti.mediaPlace ? [{ ref: { kind: 'text' as const, id: ti.id }, place: ti.mediaPlace }] : []));
  const text: MediaItem[] = pieces.flatMap((ti) =>
    ti.pngRef && ti.pngAt
      ? [
          {
            ref: { kind: 'text', id: ti.id },
            key: photoKey({ kind: 'text', id: ti.id }),
            thumb: textImageHref(ti.id, ti.pngAt),
            // Las subidas a mano a la carpeta del Drive, por su nombre.
            label: ti.fromDrive ? `Imagen con texto del Drive: ${ti.fileName ?? 'sin nombre'}` : `Imagen con texto ${ti.slot}`,
            note:
              (ti.fromDrive
                ? 'Subida a la carpeta Imágenes con texto del Drive'
                : `Generada el ${ti.pngAt.toLocaleDateString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' })}${ti.mediaPlace ? `. Va en el lugar ${ti.mediaPlace}` : ''}`) +
              (textInChannel.get(ti.id) ? `. En ${channelName} es la foto ${textInChannel.get(ti.id)}` : ''),
          },
        ]
      : [],
  );
  const textFixed = textPlaces.map((t) => ({ item: text.find((m) => m.key === photoKey(t.ref))!, place: t.place }));
  // Al armar como el protocolo: la imagen con texto 1 va segunda y la tabla técnica del Drive tercera.
  // Las demás imágenes con texto entran solo si tienen lugar fijo.
  const protocolTexts = pieces.flatMap((ti) => {
    if (!ti.pngRef || !ti.pngAt) return [];
    // La regla manda: la imagen con texto 1 va segunda y la tabla tercera, tengan el lugar fijo que tengan.
    const place = !ti.fromDrive && ti.slot === 1 ? 2 : ti.fromDrive && /tabla/i.test(ti.fileName ?? '') ? 3 : ti.mediaPlace;
    const item = text.find((m) => m.key === photoKey({ kind: 'text', id: ti.id }));
    return place && item ? [{ item, place }] : [];
  });
  const all = new Map([...channel, ...corrected, ...text, ...assets].map((m) => [m.key, m]));
  const saved = parseMedia(p.media);
  const media = saved && sole ? soleMeasurePhotos(saved, allMeasures, sole) : saved;
  // Una foto del canal que no es de esta publicación pero sigue en otra medida de la familia: está disponible.
  const missingChannel = (media ?? []).flatMap((r) => (r.kind === 'channel' && !all.has(photoKey(r)) ? [r.id] : []));
  const inFamily = missingChannel.length > 0 ? await familyChannelPhotos(db, p.id) : new Map<string, string>();
  const current = (media ?? channel.map((c) => c.ref)).map((ref): MediaItem => {
    const elsewhere = ref.kind === 'channel' ? inFamily.get(ref.id) : undefined;
    const found = all.get(photoKey(ref)) ?? {
      ref,
      key: photoKey(ref),
      thumb: ref.kind === 'edit' || ref.kind === 'text' ? null : ref.url || null,
      label: ref.kind === 'edit' ? 'Corregida' : ref.kind === 'text' ? 'Imagen con texto' : 'Foto',
      note: elsewhere ? `En ${channelName}, en ${elsewhere}` : 'Ya no está disponible',
    };
    // Con las medidas que tiene en esta publicación; las que ya no están en la ficha se caen.
    const kept = marks(photoVariants(ref));
    const lost = measures.length >= 2 && photoVariants(ref).some((k) => !kept.includes(k)) && kept.length === 0;
    return { ...found, ref: withMarks(found.ref, knownMarks(ref, measures)), note: lost ? 'Su medida ya no está en la ficha: quedó en Todas' : found.note };
  });
  // Las que se pueden elegir, sin marcas: al agregarlas son de todas.
  const plain = (list: MediaItem[]) => list.map((m) => ({ ...m, ref: withMarks(m.ref, { ...m.ref, variants: [], positions: {} }) }));
  const videoMarks = parseVideoVariants(p.videoVariants);
  const clipRules = adapter.clips;
  const variations = parseVariations(copy?.variations);
  return {
    publication: { id: p.id, productId: p.productId, externalId: p.externalId },
    channelName,
    // Las fotos de una sola publicación; family, las de todas las medidas de su familia (src/lib/family-media.ts).
    family: false,
    // Sin elegir: usa las del canal.
    following: media === null,
    // Las corregidas armadas en el orden del protocolo, cada una en su medida. Null si ninguna salió de un protocolo.
    protocol: protocolMedia(corrected, sole ? [sole.key] : allMeasures.map((m) => m.key), allMeasures, protocolTexts),
    // Lo que entra al armar como el protocolo además de las fotos, y lo que queda afuera y por qué.
    protocolTexts,
    // Dos imágenes con texto distintas con el mismo número en la medida: cuál queda.
    textConflicts: conflictNotes(shared.conflicts),
    protocolLeftOut: protocolLeftOut(corrected, sole ? [sole.key] : allMeasures.map((m) => m.key), allMeasures),
    // Las imágenes con texto con lugar fijo, que le ganan al orden del protocolo.
    textPlaces: textFixed,
    // Las imágenes con texto que ya están entre las fotos del canal, por su código allá.
    textInChannel: [...textMarks.values()].map((m) => ({
      ...m,
      externalId: p.externalId,
      position: textInChannel.get(m.textImageId) ?? null,
      fixedPlace: pieces.find((x) => x.id === m.textImageId)?.mediaPlace ?? null,
    })),
    current,
    available: { channel: plain(channel), corrected, text, assets },
    // Las medidas que se pueden marcar: con menos de dos, no hay nada que elegir.
    measures: measures.length >= 2 ? measures : [],
    // Por qué no se puede guardar todavía, por ejemplo una familia con una publicación sin medida. Null si se puede.
    measureIssue: null as string | null,
    // Leída del canal y sin variantes: allá todas las fotos se ven juntas.
    channelWithoutVariants: copy !== null && measures.length >= 2 && variations.length === 0,
    // Vende una sola medida del producto, por su SKU: todas las fotos van a ella.
    soleMeasure: sole ? { label: sole.label, sku: sole.sku } : null,
    // Las otras publicaciones que comparten las fotos en el canal: cambian con estas.
    sharedWith: (
      await photoSiblings(db, { id: p.id, productId: p.productId, storeId: p.store.id, variantKey: p.variantKey, copy })
    ).map((s) => s.externalId),
    // Los videos del producto, para mirarlos, elegir el clip y marcar sus medidas.
    videos: p.product.videos.map((v) => {
      const measure = { name: v.name, mimeType: v.mimeType, size: v.size === null ? null : Number(v.size), width: v.width, height: v.height, durationMs: v.durationMs };
      return {
        id: v.id,
        name: v.name,
        durationMs: v.durationMs,
        width: v.width,
        height: v.height,
        size: measure.size,
        measuredByBrowser: v.measuredBy === BY_BROWSER,
        check: clipRules ? checkClip(measure, clipRules) : null,
        variants: marks(videoMarks[v.id] ?? []),
      };
    }),
    // Cómo llama el canal a los clips, y los elegidos, en orden.
    clip: clipRules ? { name: clipRules.name, perVariant: clipRules.perVariant } : null,
    clipIds: p.clips.map((c) => c.videoId),
  };
}

export type MediaSources = Awaited<ReturnType<typeof loadMediaSources>>;

/**
 * Qué fotos corregidas entran al armar como el protocolo y cuáles no. Entran las
 * que salieron de un paso del protocolo; las sueltas, no. Si un paso tiene dos
 * fotos de la misma medida, va la primera: para llevar dos, el protocolo tiene
 * que tener dos pasos.
 */
function protocolItems(corrected: MediaItem[], sells: string[], measures: Measure[]) {
  const known = measures.map((m) => m.key);
  const kept: { item: MediaItem; use: string[] }[] = [];
  const loose: MediaItem[] = [];
  const repeated: MediaItem[] = [];
  const seen = new Set<string>();
  for (const m of corrected) {
    if (!m.shot?.step) {
      loose.push(m);
      continue;
    }
    const use = m.blocked ? null : protocolUse(m.shot.measure ?? null, sells, known);
    if (use === null) continue;
    const step = `${m.shot.protocol ?? ''}|${m.shot.stepPlace ?? ''}|${m.shot.step}|${m.shot.measure ?? ''}`;
    if (seen.has(step)) {
      repeated.push(m);
      continue;
    }
    seen.add(step);
    kept.push({ item: m, use });
  }
  return { kept, loose, repeated };
}

/** Las corregidas que quedan afuera al armar como el protocolo: las sueltas y las repetidas de un mismo paso. */
export function protocolLeftOut(corrected: MediaItem[], sells: string[], measures: Measure[]): { loose: MediaItem[]; repeated: MediaItem[] } {
  const { loose, repeated } = protocolItems(corrected, sells, measures);
  return { loose, repeated };
}

/**
 * Las fotos corregidas armadas como dice el protocolo: en su orden, cada una
 * en su medida, sin las de medidas que la publicación no vende ni las que el
 * canal no acepta. sells son las medidas que vende. Null si ninguna salió de un
 * protocolo, o si no queda ninguna.
 */
export function protocolMedia(
  corrected: MediaItem[],
  sells: string[],
  measures: Measure[],
  // Las imágenes con texto con lugar fijo: le ganan al orden del protocolo.
  texts: { item: MediaItem; place: number }[] = [],
): MediaItem[] | null {
  if (!corrected.some((m) => m.shot?.step)) return null;
  const items = protocolItems(corrected, sells, measures).kept;
  if (items.length === 0) return null;
  const windows = sells.length >= 2 ? sells : [];
  const refs = arrangedMedia(
    items.map(({ item, use }) => ({ ref: item.ref, use })),
    windows,
  );
  const placed = placeFixedPhotos(
    refs,
    texts.map((t) => ({ ref: t.item.ref, place: t.place })),
    windows,
  );
  const byKey = new Map([...items.map(({ item }) => item), ...texts.map((t) => t.item)].map((m) => [m.key, m]));
  return placed.map((ref) => ({ ...byKey.get(photoKey(ref))!, ref }));
}

/**
 * Guarda las fotos elegidas, en orden. Null vuelve a usar las del canal. Solo
 * acepta fotos que la publicación puede usar.
 */
export async function saveMedia(
  db: Db,
  args: {
    accountId: string;
    publicationId: string;
    refs?: PhotoRef[] | null;
    videos?: Record<string, string[]>;
    // Los videos que van como clip, en orden. Sin mandar, quedan como están.
    clips?: string[];
    userId?: string | null;
  },
): Promise<void> {
  const sources = await loadMediaSources(db, args.accountId, args.publicationId);
  const keys = (list: string[]) => knownVariants(list, sources.measures);
  const data: Prisma.PublicationUpdateInput = {};
  if (args.videos) {
    const known = new Set(sources.videos.map((v) => v.id));
    data.videoVariants = Object.fromEntries(
      Object.entries(args.videos).flatMap(([id, list]) => (known.has(id) && keys(list).length > 0 ? [[id, [...new Set(keys(list))].sort()]] : [])),
    );
  }
  if (args.refs === null) data.media = Prisma.DbNull;
  else if (args.refs) {
    const refs = cleanMedia(args.refs).map((r) => knownMarks(r, sources.measures));
    if (refs.length === 0) throw new MediaError('Elegí al menos una foto.');
    const allowed = new Set([...sources.available.channel, ...sources.available.corrected, ...sources.available.text, ...sources.available.assets].map((m) => m.key));
    if (refs.some((r) => !allowed.has(photoKey(r)))) throw new MediaError('Una de las fotos ya no está disponible. Recargá la página.');
    const blocked = sources.available.corrected.find((m) => m.blocked && refs.some((r) => photoKey(r) === m.key));
    if (blocked) throw new MediaError(`${blocked.label}: ${blocked.blocked}`);
    // Las del canal se guardan con su link, para verlas aunque cambie la lectura.
    const byKey = new Map(sources.available.channel.map((m) => [m.key, m.ref]));
    data.media = refs.map((r) => withMarks(byKey.get(photoKey(r)) ?? r, r)) as Prisma.InputJsonValue;
  }
  if (Object.keys(data).length > 0) await db.publication.update({ where: { id: args.publicationId }, data });
  if (args.clips) await setClips(db, { accountId: args.accountId, publicationId: args.publicationId, videoIds: args.clips, userId: args.userId ?? null });
}

/**
 * El archivo de una foto del paso Fotos, para subirlo al canal: el JPG
 * final de la corregida o el original de la que se usa tal cual. Null si ya no está.
 */
export async function correctedPhotoFile(db: PrismaClient, productId: string, editId: string): Promise<{ data: Uint8Array; type: string; name: string } | null> {
  const edit = (await finishedEdits(db, productId)).find((e) => e.id === editId);
  if (!edit) return null;
  const res = await readStored(db, edit.file.url);
  if (!res) return null;
  return { data: new Uint8Array(await res.arrayBuffer()), type: edit.file.type, name: edit.file.name };
}

/**
 * Las fotos, como las pide el canal: las corregidas se suben como archivo. Con
 * varias medidas en la ficha, también qué fotos ve el comprador en cada una.
 */
export async function picturesFor(
  db: PrismaClient,
  productId: string,
  refs: PhotoRef[],
  // Lo que se leyó del canal: si vende una sola medida, van las de esa medida, sin repartir.
  copy: { variations: unknown; details: unknown } | null = null,
  // La medida elegida en la publicación, si vende una sola.
  soldMeasure: string | null = null,
) {
  const variants = await db.productVariant.findMany({ where: { productId }, orderBy: { position: 'asc' }, select: { sku: true, measure: true } });
  const allMeasures = measuresOf(variants);
  const sole = soleMeasureOf(allMeasures, copy, soldMeasure);
  const measures = sole ? [] : allMeasures;
  const chosen = sole ? soleMeasurePhotos(refs, allMeasures, sole) : refs;
  const pictures: ChannelPicture[] = [];
  const origins: (string | null)[] = [];
  // De qué imagen con texto es cada una, en el mismo orden.
  const texts: (string | null)[] = [];
  const problems: string[] = [];
  const sent: PhotoRef[] = [];
  for (const ref of chosen) {
    if (ref.kind === 'channel') pictures.push({ kind: 'existing', id: ref.id });
    else if (ref.kind === 'asset') pictures.push({ kind: 'link', url: ref.url });
    else if (ref.kind === 'text') {
      const png = await textImagePng(db, ref.id);
      if (!png) {
        problems.push('La imagen con texto ya no está disponible: generala de nuevo o sacala de la lista.');
        continue;
      }
      pictures.push({ kind: 'file', data: png.data, type: png.type, name: png.name });
    } else {
      const file = await correctedPhotoFile(db, productId, ref.editId);
      if (!file) {
        problems.push('Una foto del paso Fotos ya no está disponible: sacala de la lista.');
        continue;
      }
      pictures.push({ kind: 'file', ...file });
    }
    origins.push(ref.kind === 'edit' ? ref.editId : null);
    texts.push(ref.kind === 'text' ? ref.id : null);
    sent.push(ref);
  }
  // Cada foto con las medidas que valen, y su lugar en la lista.
  const marked = sent.map((ref) => knownMarks(ref, measures));
  const placed = marked.map((ref, at) => ({ ...ref, at }));
  const layout: ChannelPictureLayout = {
    variants: measures.length >= 2 ? measures.map((m) => ({ sku: m.sku, measure: m.measure, pictures: variantPhotos(placed, m.key).map((r) => r.at) })) : [],
    general: placed.filter((r) => photoVariants(r).length === 0).map((r) => r.at),
  };
  // sent: las fotos que van, con las medidas con que van, en el mismo orden que pictures.
  return { pictures, origins, texts, problems, layout, sent: marked };
}
