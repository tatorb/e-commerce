import { sharedTexts } from '@/lib/text-images/sharing';
import type { PrismaClient } from '@/generated/prisma/client';
import type { ChannelStatus } from '@/generated/prisma/enums';
import { auditAction, type AuditAction, type ClipState } from '@/domain/media-audit';
import { LAST_PHOTO_STEP } from '@/domain/photo-steps';
import { measuresOf, photoOriginsOf, soleMeasureOf } from '@/lib/media';

// La revisión de multimedia en tanda (src/domain/media-audit.ts): arma, por
// producto y medida publicada, lo que hay del protocolo, del clip y de las
// imágenes con texto, y si ya está en la galería de esa medida en el canal.

type Db = PrismaClient;

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

export type AuditRow = {
  productId: string;
  product: string;
  partNumber: string | null;
  // La medida: su clave y su nombre. Null: la publicación lleva todas las medidas, o el producto tiene una sola.
  measureKey: string | null;
  measure: string | null;
  publications: { id: string; externalId: string | null; status: ChannelStatus; main: boolean }[];
  protocolPhotos: number;
  steps: string[];
  inChannel: number;
  // conflict: dos publicaciones de la medida tienen imágenes con texto distintas con el mismo número.
  textImage: { exists: boolean; inChannel: boolean; conflict?: boolean };
  techTable: { exists: boolean; inChannel: boolean };
  // Las fotos que la medida tiene hoy en el canal y la app no reconoce como del protocolo, ni como imagen con texto ni tabla: su código allá.
  oldPhotos: string[];
  // La portada de la principal es una foto vieja.
  oldCover: boolean;
  // Lo que no está en su lugar en la galería de la principal.
  misplaced: string[];
  clip: ClipState;
  // La clave de la edición que espera aprobación.
  clipEdit: string | null;
  action: AuditAction;
  why: string;
};

/** La revisión de multimedia de la cuenta, o de esos productos: una fila por producto y medida publicada. */
export async function mediaAudit(db: Db, args: { accountId: string; productIds?: string[] }): Promise<AuditRow[]> {
  const product = { accountId: args.accountId, ...(args.productIds ? { id: { in: args.productIds } } : {}) };
  const [pubs, ready, texts, clips, videos] = await Promise.all([
    db.publication.findMany({
      where: { product, channelStatus: { notIn: ['CLOSED', 'DELETED'] }, externalId: { not: null } },
      orderBy: { createdAt: 'asc' },
      select: {
        id: true,
        externalId: true,
        channelStatus: true,
        variantKey: true,
        mainOptionId: true,
        productId: true,
        product: { select: { name: true, partNumber: true, variants: { orderBy: { position: 'asc' }, select: { sku: true, measure: true } } } },
        channelCopy: { select: { photoIds: true, photoOrigins: true, variations: true, details: true, missingSince: true } },
      },
    }),
    // Las corregidas listas para usar. Las que salieron de un paso del protocolo son las que se cuentan; las sueltas
    // no, pero tampoco son fotos viejas cuando están en la galería.
    db.photoEdit.findMany({
      where: {
        product,
        archivedAt: null,
        OR: [{ asIs: true }, { runs: { some: { step: LAST_PHOTO_STEP, status: 'APPROVED', jpgUrl: { not: null } } } }],
      },
      select: { id: true, productId: true, variantKey: true, shootStepId: true, shootStep: { select: { title: true, mediaPosition: true, protocol: { select: { position: true } } } } },
    }),
    db.publicationTextImage.findMany({
      where: { publication: { product }, textImage: { pngRef: { not: null } } },
      select: { publicationId: true, channelPhotoId: true, textImage: { select: { id: true, slot: true, fromDrive: true, fileName: true } } },
    }),
    db.publicationClip.findMany({ where: { uploadedAt: { not: null }, publication: { product } }, select: { publicationId: true } }),
    db.productVideo.findMany({
      where: { product, goneAt: null, editedBy: { status: { in: ['REVIEW', 'APPROVED'] } } },
      select: { productId: true, variantKey: true, editedBy: { select: { id: true, status: true, video: { select: { variantKey: true } } } } },
    }),
  ]);
  const edits = ready.filter((e) => e.shootStepId !== null);
  const uploaded = new Set(clips.map((c) => c.publicationId));
  const rows = new Map<string, AuditRow & { pubIds: Set<string>; photoIds: Set<string>; origins: Set<string>; originOf: Map<string, string>; known: string[]; mainGallery: string[] }>();
  for (const p of pubs) {
    const measures = measuresOf(p.product.variants);
    const copy = p.channelCopy && !p.channelCopy.missingSince ? p.channelCopy : null;
    // La medida que vende: la elegida, o la de su SKU si en el canal no tiene medidas. Null: lleva todas.
    const sole = measures.length >= 2 ? soleMeasureOf(measures, copy, p.variantKey) : null;
    const key = `${p.productId}|${sole?.key ?? ''}`;
    let row = rows.get(key);
    if (!row) {
      row = {
        productId: p.productId,
        product: p.product.name,
        partNumber: p.product.partNumber?.trim() || null,
        measureKey: sole?.key ?? null,
        measure: sole?.label ?? (measures.length === 1 ? measures[0].measure : null),
        publications: [],
        protocolPhotos: 0,
        steps: [],
        inChannel: 0,
        textImage: { exists: false, inChannel: false },
        techTable: { exists: false, inChannel: false },
        oldPhotos: [],
        oldCover: false,
        misplaced: [],
        mainGallery: [],
        clip: 'sin video',
        clipEdit: null,
        action: 'nada',
        why: '',
        pubIds: new Set(),
        photoIds: new Set(),
        origins: new Set(),
        originOf: new Map(),
        known: measures.map((m) => m.key),
      };
      rows.set(key, row);
    }
    row.publications.push({ id: p.id, externalId: p.externalId, status: p.channelStatus, main: p.mainOptionId === null });
    row.pubIds.add(p.id);
    const ids = strings(copy?.photoIds);
    // La galería que ve el comprador: la de la principal, en su orden.
    if (p.mainOptionId === null && row.mainGallery.length === 0) row.mainGallery = ids;
    ids.forEach((id) => row.photoIds.add(id));
    const origins = photoOriginsOf(copy?.photoOrigins);
    for (const id of ids) {
      if (!origins[id]) continue;
      row.origins.add(origins[id]);
      row.originOf.set(id, origins[id]);
    }
  }
  const shared = await sharedTexts(db, [...rows.values()].flatMap((r) => r.publications.filter((x) => x.main).map((x) => x.id)));
  for (const row of rows.values()) {
    // Le tocan las fotos de su medida y las de todas. Si la publicación lleva todas las medidas, todas.
    const mine = edits.filter((e) => e.productId === row.productId && (row.measureKey === null || e.variantKey === null || e.variantKey === row.measureKey));
    // Se cuenta un paso por medida, no fotos: con dos fotos del mismo paso y medida el orden sube una sola.
    const shots = new Map<string, typeof mine>();
    for (const e of mine) shots.set(`${e.shootStepId}|${e.variantKey ?? ''}`, [...(shots.get(`${e.shootStepId}|${e.variantKey ?? ''}`) ?? []), e]);
    row.protocolPhotos = shots.size;
    row.steps = [...new Set(mine.flatMap((e) => (e.shootStep ? [e.shootStep.title] : [])))];
    row.inChannel = [...shots.values()].filter((list) => list.some((e) => row.origins.has(e.id))).length;
    for (const t of texts.filter((x) => row.pubIds.has(x.publicationId))) {
      const slot = t.textImage.fromDrive && /tabla/i.test(t.textImage.fileName ?? '') ? row.techTable : t.textImage.fromDrive ? null : row.textImage;
      if (!slot) continue;
      slot.exists = true;
      if (t.channelPhotoId && row.photoIds.has(t.channelPhotoId)) slot.inChannel = true;
    }
    // Dos distintas con el mismo número entre la principal y sus formas de cobro: falta elegir cuál queda.
    if (row.publications.some((x) => (shared.get(x.id)?.conflicts.length ?? 0) > 0)) row.textImage.conflict = true;
    // Lo que quedaría de antes: lo que hay en el canal que no salió de una foto del protocolo ni es imagen con texto o tabla.
    // Una corregida del producto, de esta medida o de todas, no es una foto vieja aunque no tenga el paso marcado.
    const mineIds = new Set(ready.filter((e) => e.productId === row.productId && (row.measureKey === null || e.variantKey === null || e.variantKey === row.measureKey)).map((e) => e.id));
    const textCodes = new Set(texts.filter((x) => row.pubIds.has(x.publicationId)).flatMap((x) => (x.channelPhotoId ? [x.channelPhotoId] : [])));
    row.oldPhotos = [...row.photoIds].filter((id) => !textCodes.has(id) && !mineIds.has(row.originOf.get(id) ?? ''));
    const gallery = row.mainGallery;
    const olds = new Set(row.oldPhotos);
    row.oldCover = gallery.length > 0 && olds.has(gallery[0]);
    // El orden de la galería armada: la primera del protocolo de portada, la imagen con texto 1 segunda y la tabla técnica tercera.
    if (mine.length > 0 && gallery.length > 0 && row.oldPhotos.length === 0 && row.inChannel >= shots.size) {
      const placeOf = (e: (typeof mine)[number]) => [e.shootStep?.protocol.position ?? 0, e.shootStep?.mediaPosition ?? 0] as const;
      const first = mine.reduce((a, b) => (placeOf(b)[0] < placeOf(a)[0] || (placeOf(b)[0] === placeOf(a)[0] && placeOf(b)[1] < placeOf(a)[1]) ? b : a));
      const firsts = new Set(mine.filter((e) => placeOf(e)[0] === placeOf(first)[0] && placeOf(e)[1] === placeOf(first)[1]).map((e) => e.id));
      if (!firsts.has(row.originOf.get(gallery[0]) ?? '')) row.misplaced.push(`la portada no es la de «${first.shootStep?.title ?? 'el primer paso'}»`);
      const mineTexts = texts.filter((x) => row.pubIds.has(x.publicationId) && x.channelPhotoId && gallery.includes(x.channelPhotoId));
      const textOne = mineTexts.find((x) => !x.textImage.fromDrive && x.textImage.slot === 1);
      const table = mineTexts.find((x) => x.textImage.fromDrive && /tabla/i.test(x.textImage.fileName ?? ''));
      if (textOne && gallery[1] !== textOne.channelPhotoId) row.misplaced.push('la imagen con texto 1 no está segunda');
      if (table && gallery[textOne ? 2 : 1] !== table.channelPhotoId) row.misplaced.push(`la tabla técnica no está ${textOne ? 'tercera' : 'segunda'}`);
    }
    // El clip: el subido a alguna publicación de la medida; si no, el editado para esta medida o para todas.
    const edited = videos.filter((v) => {
      const of = v.variantKey ?? v.editedBy?.video.variantKey ?? null;
      return v.productId === row.productId && (row.measureKey === null || of === null || of === row.measureKey);
    });
    const waiting = edited.find((v) => v.editedBy?.status === 'REVIEW');
    if ([...row.pubIds].some((id) => uploaded.has(id))) row.clip = 'en el canal';
    else if (waiting) {
      row.clip = 'listo sin aprobar';
      row.clipEdit = waiting.editedBy!.id;
    } else if (edited.length > 0) row.clip = 'aprobado sin subir';
    // Fotos del protocolo con una medida que ya no está en la ficha: no se sabe de cuál son.
    const lost = row.known.length >= 2 ? edits.filter((e) => e.productId === row.productId && e.variantKey !== null && !row.known.includes(e.variantKey)).length : 0;
    const issue = lost > 0 ? `${lost === 1 ? 'Una foto del protocolo tiene' : `${lost} fotos del protocolo tienen`} una medida que ya no está en la ficha (check_photo_measures).` : null;
    const a = auditAction({ protocolPhotos: row.protocolPhotos, inChannel: row.inChannel, clip: row.clip, issue, oldPhotos: row.oldPhotos.length, oldCover: row.oldCover, misplaced: row.misplaced });
    row.action = a.action;
    row.why = a.why;
    // La principal primero.
    row.publications.sort((x, y) => Number(y.main) - Number(x.main));
  }
  return [...rows.values()].map((r) => ({
    productId: r.productId,
    product: r.product,
    partNumber: r.partNumber,
    measureKey: r.measureKey,
    measure: r.measure,
    publications: r.publications,
    protocolPhotos: r.protocolPhotos,
    steps: r.steps,
    inChannel: r.inChannel,
    textImage: r.textImage,
    techTable: r.techTable,
    oldPhotos: r.oldPhotos,
    oldCover: r.oldCover,
    misplaced: r.misplaced,
    clip: r.clip,
    clipEdit: r.clipEdit,
    action: r.action,
    why: r.why,
  }));
}
